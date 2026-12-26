/**
 * One web conversation: the turn lifecycle plus a small event hub the SSE
 * streams subscribe to.
 *
 * Modelled on the TUI chat session (src/tui/chatSession.ts): a real turn
 * through `runTurn`, trusted like an allow-listed Telegram principal, with
 * history, retrieval, durable facts and turn indexing behaving as on every
 * other channel. Differences are presentational only:
 *
 *   - no segmenter and no narration bubbles: the whole answer streams into
 *     ONE message on the client;
 *   - raw reasoning is requested (`streamReasoning`) and forwarded as
 *     ephemeral `thinking` events. It is never persisted, logged or folded
 *     into the reply — the same rules as `replay` chunks;
 *   - an in-flight snapshot and a bounded cache of completed traces let
 *     the same login recover live details after an app reload.
 */

import { homedir } from "node:os";

import type { Config } from "../../config.ts";
import type { ContextUse, Harness, HarnessChunk, ModelStatus } from "../../harnesses/types.ts";
import { log } from "../../lib/logger.ts";
import type { MemoryStore } from "../../memory/store.ts";
import { makeDurableFactPuller, makeFactExtractor } from "../../orchestrator/durableFacts.ts";
import { makeRetriever } from "../../orchestrator/retrieval.ts";
import { runTurn, type TurnInput } from "../../orchestrator/turn.ts";
import { makeTurnIndexer } from "../../orchestrator/turnIndexer.ts";
import { handleSlashCommand, type ActiveTurnHandle } from "../commands.ts";
import { notesIn, type OwnerMemory } from "./memory.ts";
import { abortReasonString, persistInterruptedTurn } from "../core/interrupted.ts";
import {
  steeringTranscriptText,
  TurnSteering,
  type SteerMode,
  type SteerState,
} from "../../lib/turnSteering.ts";

/** Conversation key for one tailnet login. */
export function webConversationKey(login: string): string {
  return `web:${login.toLowerCase()}`;
}

export interface WebToolCall {
  index: number;
  title: string;
  startedAt: number;
  ms?: number;
}

export interface WebUserMessage {
  text: string;
  /** Inbox file names (basename only) of images sent with the message. */
  images: string[];
  /** True when `text` came from a voice transcript. */
  voice?: boolean;
}

export type WebEvent =
  | { type: "turn.start"; turnId: string; at: number; user: WebUserMessage }
  | { type: "text"; turnId: string; text: string }
  | { type: "thinking"; turnId: string; text: string }
  | { type: "tool"; turnId: string; index: number; title: string }
  | { type: "tool.done"; turnId: string; index: number; ms: number }
  | { type: "status"; turnId: string; note: string }
  /** `facts`: how many stored facts and notes the prompt had, under the saved reply's `id`. */
  | { type: "done"; turnId: string; text: string; at: number; id?: number; facts?: number }
  | { type: "error"; turnId: string; message: string }
  /**
   * An instruction added while the turn runs. `carried`: the turn ended before
   * Pi took it, so it starts the next turn instead.
   */
  | { type: "steer"; turnId: string; steer: WebSteer }
  /** How full the model's context is; kept after the turn as the last reading. Null: a model is loading. */
  | { type: "context"; context: ContextUse | null }
  /** See WebPreparing; null when that is over. */
  | { type: "preparing"; phase: WebPreparing | null }
  /** Another process added to the conversation (`phantombot notify`): reload it. */
  | { type: "history" }
  /** Out-of-turn reply (slash commands, voice/upload problems). */
  | { type: "notice"; text: string; at: number };

export interface WebSteer {
  id: string;
  mode: SteerMode;
  text: string;
  state: SteerState | "carried";
  at: number;
}

export type WebSteerResult =
  | { status: "accepted"; turnId: string; steer: WebSteer }
  /** No turn was running: the text started an ordinary turn. */
  | { status: "started"; turnId: string }
  | { status: "rejected"; reason: string };

/** What happens before a message can be answered: the model loads, or reads the chat. */
export type WebPreparing = "loading" | "reading";

/** The turn in flight, as a reconnecting client needs it. */
export interface WebTurnSnapshot {
  turnId: string;
  at: number;
  user: WebUserMessage;
  text: string;
  thinking: string;
  tools: WebToolCall[];
  status?: string;
  steers?: WebSteer[];
}

export interface WebHistoryMessage {
  role: "user" | "assistant";
  text: string;
  at: number;
  trace?: WebCompletedTrace;
  /** How many stored facts and notes the prompt had, and the row id to ask for them. */
  id?: number;
  facts?: number;
}

const tokenCount = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
const tokenRate = new Intl.NumberFormat("en", { maximumFractionDigits: 0 });

function modelStatusNote(status: Exclude<ModelStatus, { phase: "context" }>): string {
  if (status.phase === "waiting") return "Waiting for llama.cpp…";
  const speed = status.tokensPerSecond ? ` · ${tokenRate.format(status.tokensPerSecond)} tok/s` : "";
  if (status.phase === "prefill") {
    const cached = status.cached ? ` (${tokenCount.format(status.cached).toLowerCase()} cached)` : "";
    return `Prefilling ${tokenCount.format(status.processed).toLowerCase()}/${tokenCount.format(status.total).toLowerCase()}${cached}${speed}`;
  }
  const label = { thinking: "Thinking", writing: "Writing", "tool-call": "Preparing tool call" }[status.phase];
  return label + speed;
}

interface WebCompletedTrace {
  thinking: string;
  tools: WebToolCall[];
  truncated: boolean;
}

const COMPLETED_TRACE_TTL_MS = 30 * 60_000;
const COMPLETED_TRACE_LIMIT = 8;
const COMPLETED_THINKING_LIMIT = 64_000;
const COMPLETED_TOOL_LIMIT = 40;
const COMPLETED_TOOL_TITLE_LIMIT = 512;

export interface WebSessionInput {
  config: Config;
  persona: string;
  agentDir: string;
  login: string;
  harnesses: Harness[];
  memory: MemoryStore;
  /** Absolute path of this conversation's upload inbox. */
  inboxDir: string;
  /** Set when this login may see the persona's memory: records what each reply had. */
  ownerMemory?: OwnerMemory;
  /** Test seam: replaces the orchestrator. */
  runTurnImpl?: (input: TurnInput) => AsyncIterable<HarnessChunk>;
  /** Test seam / lifecycle: forwarded to the slash dispatcher. */
  serviceControl?: import("../../lib/systemd.ts").ServiceControl;
  now?: () => number;
}

export interface WebSession {
  readonly conversation: string;
  readonly busy: boolean;
  snapshot(): WebTurnSnapshot | undefined;
  /** The last context reading, if a turn has given one since the start. */
  context(): ContextUse | undefined;
  history(limit: number): Promise<WebHistoryMessage[]>;
  /** Emit `history` when rows appeared that this session did not write. */
  checkHistory(): Promise<void>;
  subscribe(listener: (event: WebEvent) => void): () => void;
  /** Start a turn. Returns undefined when one is already running. */
  startTurn(user: WebUserMessage, harnessText: string, imagePaths?: readonly string[]): string | undefined;
  /** Promise of the turn in flight (tests). */
  idle(): Promise<void>;
  /** Have the model read the chat's prompt; a turn that starts meanwhile takes over. */
  readAhead(announce?: boolean): Promise<void>;
  /** The model is being loaded: nothing is in its context yet. */
  loading(on: boolean): void;
  /** What the app shows in between messages, if anything. */
  preparing(): WebPreparing | undefined;
  /** A slash command, or null when the text is not one. */
  command(text: string): Promise<string | null>;
  notice(text: string): void;
  stop(reason?: string): boolean;
  /** Add an instruction to the running turn (steer now, or queue for after it). */
  steer(mode: SteerMode, text: string): WebSteerResult;
}

/** `tool: read` → "read"; anything else → undefined. */
export function provisionalToolName(title: string): string | undefined {
  const m = /^tool: ([\w.-]+)$/.exec(title.trim());
  return m?.[1];
}

/** Does an execution title (`read: path`, `bash`) belong to tool `name`? */
export function executionMatches(title: string, name: string): boolean {
  const t = title.trim().toLowerCase();
  const n = name.toLowerCase();
  return t === n || t.startsWith(`${n}:`) || t.startsWith(`${n} `);
}

/** How a web message was spoken and will be heard; the model is told so. */
export interface WebSpeechContext {
  /** The text came from the app's speech recognition. */
  dictated?: boolean;
  /** The app reads the reply aloud with text-to-speech. */
  spoken?: boolean;
}

export const DICTATED_NOTE =
  "[dictated: this message was spoken and transcribed by speech recognition; it may contain recognition errors]";
export const SPOKEN_NOTE =
  "[read aloud: the app speaks your reply with an English-only voice. Reply in English, whatever language the message is in. " +
  "Write for listening: short, natural spoken sentences; " +
  "no markdown, headings, tables, lists, code, links or emoji. Put anything that must be read on screen in a short " +
  "separate line and say so.]";

/** Build the text the harness sees for a message with images and speech notes. */
export function harnessTextFor(
  text: string,
  imagePaths: string[],
  speech: WebSpeechContext = {},
): string {
  const lines = imagePaths.map((p) => `[attached: ${p}]`);
  if (speech.dictated) lines.push(DICTATED_NOTE);
  if (speech.spoken) lines.push(SPOKEN_NOTE);
  const caption = text.trim();
  if (lines.length === 0) return caption;
  return caption ? `${caption}\n\n${lines.join("\n")}` : lines.join("\n");
}

export function createWebSession(input: WebSessionInput): WebSession {
  const now = input.now ?? Date.now;
  const conversation = webConversationKey(input.login);
  const listeners = new Set<(event: WebEvent) => void>();
  const completedTraces = new Map<number, {
    trace: WebCompletedTrace;
    expiresAt: number;
    timer: ReturnType<typeof setTimeout>;
  }>();
  const startedAt = now();
  let current: WebTurnSnapshot | undefined;
  let contextUse: ContextUse | undefined;
  let activeTurn: ActiveTurnHandle | undefined;
  let steering: TurnSteering | undefined;
  let running: Promise<void> = Promise.resolve();
  let seq = 0;

  const emit = (event: WebEvent): void => {
    for (const l of listeners) {
      try {
        l(event);
      } catch (e) {
        log.debug("web: listener threw", { error: (e as Error).message });
      }
    }
  };

  let newestRow: number | undefined;
  /** What the last turn saved: the app already shows these rows. */
  let ownRows: string[] = [];

  function setContext(context: ContextUse | undefined) {
    contextUse = context;
    emit({ type: "context", context: context ?? null });
  }

  let preparing: WebPreparing | undefined;
  function setPreparing(phase: WebPreparing | undefined) {
    if (phase === preparing) return;
    preparing = phase;
    emit({ type: "preparing", phase: phase ?? null });
  }

  function forgetTrace(rowId: number) {
    const entry = completedTraces.get(rowId);
    if (entry) clearTimeout(entry.timer);
    completedTraces.delete(rowId);
  }

  /** Row id of the reply just saved, if it is certain which one that is. */
  async function savedReply(snap: WebTurnSnapshot, userText: string, reply: string, at: number): Promise<number | undefined> {
    // The orchestrator commits a user/assistant pair before completion. Bind
    // to the saved reply's ID, so repeated replies never share anything.
    const [user, assistant] = await input.memory.recentTurnsForConversationDisplay(
      input.persona, conversation, 2,
    );
    if (user?.role !== "user" || user.text !== userText ||
        assistant?.role !== "assistant" || assistant.text !== reply) return;
    const savedAt = assistant.createdAt.getTime();
    if (user.createdAt.getTime() > savedAt || savedAt < snap.at || savedAt > at) return;
    return assistant.id;
  }

  function rememberTrace(snap: WebTurnSnapshot, replyId: number, at: number) {
    if (!snap.thinking && !snap.tools.length) return;
    // Copy trimmed strings so a retained substring cannot hold the full
    // in-flight trace's backing allocation.
    const thinking = snap.thinking.length > COMPLETED_THINKING_LIMIT
      ? Buffer.from(snap.thinking.slice(-COMPLETED_THINKING_LIMIT)).toString()
      : snap.thinking;
    const tools = snap.tools.slice(-COMPLETED_TOOL_LIMIT).map((tool) => ({
      ...tool,
      title: tool.title.length > COMPLETED_TOOL_TITLE_LIMIT
        ? Buffer.from(tool.title.slice(0, COMPLETED_TOOL_TITLE_LIMIT)).toString()
        : tool.title,
    }));
    const trace = {
      thinking, tools,
      truncated: thinking.length < snap.thinking.length || tools.length < snap.tools.length ||
        snap.tools.some(({ title }) => title.length > COMPLETED_TOOL_TITLE_LIMIT),
    };
    forgetTrace(replyId);
    if (completedTraces.size === COMPLETED_TRACE_LIMIT) {
      forgetTrace(completedTraces.keys().next().value!);
    }
    const timer = setTimeout(() => forgetTrace(replyId), COMPLETED_TRACE_TTL_MS);
    timer.unref();
    completedTraces.set(replyId, { trace, expiresAt: at + COMPLETED_TRACE_TTL_MS, timer });
  }

  /** A turn of this chat. Read-ahead shares it: any difference in the system prompt would waste the reading. */
  const chatTurn = (userMessage: string, signal: AbortSignal): TurnInput => ({
    persona: input.persona,
    conversation,
    systemPromptSuffix:
      "To send an image requested by this Web chat, use your existing local file tools. " +
      "Copy the actual JPEG, PNG, GIF or WebP to this conversation's attachment folder " +
      `${JSON.stringify(input.inboxDir)} (create the folder if needed). ` +
      "Use the first 16 lowercase hex characters of its SHA-256 as the filename, plus .jpg, .png, .gif or .webp. " +
      "Then include Markdown ![description](api/file/<filename>) in your answer. " +
      "Only copy an image the user has asked you to share in this conversation.",
    agentDir: input.agentDir,
    workingDir: homedir(),
    harnesses: input.harnesses,
    memory: input.memory,
    idleTimeoutMs: input.config.harnessIdleTimeoutMs,
    hardTimeoutMs: input.config.harnessHardTimeoutMs,
    softTimeoutMs: input.config.harnessSoftTimeoutMs,
    nudgeCap: input.config.harnessNudgeCap,
    toolTimeoutMs: input.config.harnessToolTimeoutMs,
    thinkingTimeoutMs: input.config.harnessThinkingTimeoutMs,
    // Every chat channel passes this: without it the turn takes the
    // cache-hostile layout (volatile context inside the system prompt), and
    // hybrid models then re-process the whole prompt on every turn.
    promptCache: input.config.promptCache,
    noHistory: false,
    // Trusted: the speaker is an allow-listed tailnet login, the same grant
    // an allow-listed Telegram user gets. No screener is built.
    trusted: true,
    origin: "channel",
    replyAudience: "private",
    toolNarration: true,
    streamReasoning: true,
    streamModelStatus: true,
    userMessage,
    signal,
  });

  /** Read-ahead in progress. */
  let reading: { controller: AbortController; done: Promise<void> } | undefined;

  async function read(signal: AbortSignal, stop: () => void): Promise<void> {
    const turns = input.runTurnImpl ?? runTurn;
    for await (const chunk of turns({ ...chatTurn(".", signal), readAhead: true })) {
      if (chunk.type === "model-status" && chunk.status.phase === "context") {
        setContext({ ...chunk.status.context, turn: 0 });
        continue;
      }
      // The first output means the prompt has been read. Keep draining after
      // the abort: the turn closes its prompt-cache epoch at its end.
      const phase = chunk.type === "model-status" ? chunk.status.phase : chunk.type;
      if (["thinking", "writing", "tool-call", "reasoning", "text"].includes(phase)) stop();
      if (chunk.type === "error" && !signal.aborted) log.warn("web: read ahead failed", { error: chunk.error });
    }
  }

  async function run(
    turnId: string,
    harnessText: string,
    steering: TurnSteering,
    imagePaths?: readonly string[],
  ): Promise<void> {
    const controller = activeTurn!.controller;
    setPreparing(undefined); // from here the turn's own status tells it
    // What has been read so far stays in the slot; this turn goes on from there.
    if (reading) {
      reading.controller.abort("turn");
      await reading.done;
    }
    let final = "";
    let completed = false;
    const snap = current!;
    let hasModelStatus = false;
    const setStatus = (note: string) => {
      if (snap.status === note) return;
      snap.status = note;
      emit({ type: "status", turnId, note });
    };
    /** Placeholder rows (`tool: <name>`) awaiting their execution row. */
    const provisional: { name: string; index: number }[] = [];
    /** The executing tool call, closed by the next tool or the end of the turn. */
    let open: number | undefined;
    const closeOpenTool = () => {
      if (open === undefined) return;
      const call = snap.tools[open]!;
      open = undefined;
      if (call.ms !== undefined) return;
      call.ms = now() - call.startedAt;
      emit({ type: "tool.done", turnId, index: call.index, ms: call.ms });
    };
    const turnInput: TurnInput = {
      ...chatTurn(harnessText, controller.signal),
      ...(imagePaths?.length ? { imagePaths } : {}),
      steering,
    };
    /** Stored facts and notes in this prompt. */
    const shown = new Set<string>();
    if (!input.runTurnImpl) {
      const retrieve = makeRetriever(input.config, input.persona, input.agentDir, conversation);
      turnInput.retrieve = retrieve && (async (query, signal) => {
        const block = await retrieve(query, signal);
        for (const ref of notesIn(block)) shown.add(ref);
        return block;
      });
      turnInput.indexTurns = makeTurnIndexer(input.config, input.persona, conversation, input.memory);
      turnInput.pullFacts = makeDurableFactPuller(
        input.config,
        input.persona,
        conversation,
        input.memory,
        (facts) => { for (const f of facts) shown.add(`f${f.id}`); },
      );
      turnInput.extractFacts = makeFactExtractor(
        input.config,
        input.persona,
        conversation,
        input.memory,
        input.harnesses,
        input.agentDir,
      );
    }
    ownRows = [];
    const turns = input.runTurnImpl ?? runTurn;
    let errored = false;
    try {
      for await (const chunk of turns(turnInput)) {
        switch (chunk.type) {
          case "text":
            if (!hasModelStatus) setStatus("Writing…");
            final += chunk.text;
            snap.text += chunk.text;
            emit({ type: "text", turnId, text: chunk.text });
            break;
          case "reasoning":
            if (!hasModelStatus) setStatus("Thinking…");
            snap.thinking += chunk.text;
            emit({ type: "thinking", turnId, text: chunk.text });
            break;
          case "model-status":
            if (chunk.status.phase === "context") {
              setContext(chunk.status.context);
              break;
            }
            if (chunk.status.phase === "waiting" || chunk.status.phase === "prefill") closeOpenTool();
            hasModelStatus = true;
            setStatus(modelStatusNote(chunk.status));
            break;
          case "progress": {
            if (activeTurn) activeTurn.lastProgressNote = chunk.note;
            const title = chunk.tool?.title ?? chunk.note;
            hasModelStatus = false;
            setStatus(title);
            const name = provisionalToolName(title);
            if (name) {
              // Pi reports a call twice: `tool: <name>` when the model emits
              // it, then `<name>: <detail>` when it executes. Keep the first
              // as a placeholder the execution row replaces in place.
              const call: WebToolCall = { index: snap.tools.length, title, startedAt: now() };
              snap.tools.push(call);
              provisional.push({ name, index: call.index });
              emit({ type: "tool", turnId, index: call.index, title });
              break;
            }
            closeOpenTool();
            const match = provisional.findIndex((p) => executionMatches(title, p.name));
            if (match >= 0) {
              const { index } = provisional.splice(match, 1)[0]!;
              const call = snap.tools[index]!;
              call.title = title;
              call.startedAt = now();
              open = index;
              emit({ type: "tool", turnId, index, title });
              break;
            }
            const call: WebToolCall = { index: snap.tools.length, title, startedAt: now() };
            snap.tools.push(call);
            open = call.index;
            emit({ type: "tool", turnId, index: call.index, title });
            break;
          }
          case "replay":
            hasModelStatus = false;
            setStatus(chunk.note);
            break;
          case "heartbeat":
            break;
          case "done":
            closeOpenTool();
            final = chunk.finalText;
            completed = true;
            ownRows = [steeringTranscriptText(harnessText, steering.delivered()), final];
            break;
          case "error":
            if (controller.signal.aborted) break;
            errored = true;
            emit({ type: "error", turnId, message: chunk.error });
            break;
        }
      }
    } catch (e) {
      if (!controller.signal.aborted) {
        errored = true;
        emit({ type: "error", turnId, message: (e as Error).message });
      }
    }
    // Stopped while the prompt was still being read: show it as it stands.
    if (contextUse?.read !== undefined) {
      const { read: _read, ...rest } = contextUse;
      setContext(rest);
    }
    if (controller.signal.aborted && !completed) {
      await persistInterruptedTurn({
        memory: input.memory,
        persona: input.persona,
        conversation,
        reason: abortReasonString(controller.signal.reason),
        userMessage: steeringTranscriptText(harnessText, steering.delivered()),
        partialReply: final,
        trusted: true,
        channel: "web",
      });
    }
    if (completed || controller.signal.aborted || !errored) {
      const at = now();
      let id: number | undefined;
      let facts = 0;
      if (completed) {
        try {
          id = await savedReply(snap, steeringTranscriptText(harnessText, steering.delivered()), final, at);
          if (id !== undefined) {
            rememberTrace(snap, id, at);
            if (input.ownerMemory && shown.size) {
              await input.ownerMemory.rememberShown(id, [...shown]);
              facts = shown.size;
            }
          }
        } catch {
          log.debug("web: could not retain completed trace");
        }
      }
      emit({ type: "done", turnId, text: final, at, ...(facts ? { id, facts } : {}) });
    }
  }

  const api: WebSession = {
    conversation,
    get busy() {
      return activeTurn !== undefined;
    },
    snapshot() {
      return current
        ? {
            ...current,
            tools: current.tools.map((t) => ({ ...t })),
            steers: (current.steers ?? []).map((s) => ({ ...s })),
          }
        : undefined;
    },
    context() {
      return contextUse;
    },
    async history(limit) {
      const rows = await input.memory.recentTurnsForConversationDisplay(
        input.persona,
        conversation,
        limit,
      );
      const time = now();
      for (const [id, entry] of completedTraces) {
        if (time >= entry.expiresAt) forgetTrace(id);
      }
      const replies = rows.filter((r) => r.role === "assistant").map((r) => r.id);
      const facts = await input.ownerMemory?.shownCounts(replies).catch(() => undefined);
      return rows.map((r) => {
        const at = r.createdAt?.getTime?.() ?? NaN;
        const trace = r.role === "assistant" ? completedTraces.get(r.id)?.trace : undefined;
        return {
          role: r.role === "user" ? ("user" as const) : ("assistant" as const),
          text: r.text,
          at: Number.isFinite(at) ? at : 0,
          ...(facts?.has(r.id) ? { id: r.id, facts: facts.get(r.id) } : {}),
          ...(trace ? { trace } : {}),
        };
      });
    },
    async checkHistory() {
      const rows = await input.memory.recentTurnsForConversationDisplay(input.persona, conversation, 10);
      const newest = Math.max(0, ...rows.map((r) => r.id));
      const seen = newestRow;
      newestRow = Math.max(seen ?? 0, newest);
      if (seen !== undefined && rows.some((r) => r.id > seen && !ownRows.includes(r.text))) emit({ type: "history" });
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    startTurn(user, harnessText, imagePaths) {
      if (activeTurn) return undefined;
      const turnId = `${now().toString(36)}-${(++seq).toString(36)}`;
      const at = now();
      activeTurn = { controller: new AbortController(), startTime: at };
      const snap: WebTurnSnapshot = { turnId, at, user, text: "", thinking: "", tools: [], steers: [] };
      current = snap;
      const turnSteering = new TurnSteering(`${turnId}.`);
      steering = turnSteering;
      const steerAt = new Map<string, number>();
      turnSteering.subscribe((item) => {
        if (!steerAt.has(item.id)) steerAt.set(item.id, now());
        const steer: WebSteer = { ...item, at: steerAt.get(item.id)! };
        const list = snap.steers!;
        const i = list.findIndex((s) => s.id === item.id);
        if (i >= 0) list[i] = steer;
        else list.push(steer);
        emit({ type: "steer", turnId, steer });
      });
      emit({ type: "turn.start", turnId, at, user });
      const controller = activeTurn.controller;
      running = run(turnId, harnessText, turnSteering, imagePaths)
        .catch((e) => {
          log.error("web: turn crashed", { error: (e as Error).message });
          emit({ type: "error", turnId, message: (e as Error).message });
        })
        .finally(() => {
          // Close first: an instruction arriving from here on starts a turn.
          const missed = turnSteering.close();
          steering = undefined;
          activeTurn = undefined;
          current = undefined;
          if (!missed.length || controller.signal.aborted) return;
          // The turn ended before Pi took these: run them as the next turn,
          // in the order they were sent, rather than dropping them.
          const text = missed.map((m) => m.text).join("\n\n");
          for (const m of missed) {
            emit({ type: "steer", turnId, steer: { ...m, state: "carried", at: steerAt.get(m.id) ?? now() } });
          }
          api.startTurn({ text, images: [] }, text);
        });
      return turnId;
    },
    steer(mode, text) {
      const trimmed = text.trim();
      if (!trimmed) return { status: "rejected", reason: "empty message" };
      if (!activeTurn || !steering?.open || !current) {
        const turnId = api.startTurn({ text: trimmed, images: [] }, trimmed);
        return turnId ? { status: "started", turnId } : { status: "rejected", reason: "busy" };
      }
      if (activeTurn.controller.signal.aborted) return { status: "rejected", reason: "the turn is stopping" };
      const item = steering.add(mode, trimmed);
      if (!item) return { status: "rejected", reason: "the turn has ended" };
      const steer = current.steers?.find((s) => s.id === item.id);
      return { status: "accepted", turnId: current.turnId, steer: steer ?? { ...item, at: now() } };
    },
    idle() {
      return running;
    },
    preparing() {
      return preparing;
    },
    loading(on) {
      if (activeTurn || reading) return;
      if (on && contextUse) setContext(undefined);
      setPreparing(on ? "loading" : undefined);
    },
    async readAhead(announce) {
      if (activeTurn || reading) return;
      if (announce) setPreparing("reading");
      const controller = new AbortController();
      const done = read(controller.signal, () => controller.abort("read"))
        .catch((e) => log.warn("web: read ahead failed", { error: (e as Error).message }))
        .finally(() => {
          reading = undefined;
          setPreparing(undefined);
        });
      reading = { controller, done };
      await done;
    },
    async command(text) {
      const result = await handleSlashCommand(text, {
        chatId: conversation,
        persona: input.persona,
        // An allow-listed tailnet login is the principal (see auth.ts).
        principalAuthenticated: true,
        conversation,
        memory: input.memory,
        harnesses: input.harnesses,
        startedAt,
        activeTurn,
        config: input.config,
        serviceControl: input.serviceControl,
      });
      if (!result) return null;
      emit({ type: "notice", text: result.reply, at: now() });
      if (contextUse && !activeTurn && /^\/reset(?:\s|$)/i.test(text.trim())) {
        setContext({ ...contextUse, history: 0, turn: 0 });
      }
      if (result.afterSend) {
        void result.afterSend().catch((e) =>
          log.warn("web: command afterSend failed", { error: (e as Error).message }),
        );
      }
      return result.reply;
    },
    notice(text) {
      emit({ type: "notice", text, at: now() });
    },
    stop(reason = "stop") {
      if (!activeTurn) return false;
      activeTurn.controller.abort(reason);
      return true;
    },
  };
  return api;
}
