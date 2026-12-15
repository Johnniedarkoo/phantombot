/**
 * Active-turn steering: extra user instructions for a turn that is running.
 *
 * Delivery uses Pi's own queues. The channel adds an instruction here; the Pi
 * harness appends it to a per-spawn inbox file that the built-in steering
 * extension (see piSteeringExtension) reads and hands to
 * `pi.sendUserMessage(text, { deliverAs })`. Pi then applies its own boundary:
 *
 *   - "steer": after the tool calls of the current assistant message finish,
 *     before the next model call;
 *   - "queue": a follow-up, taken only when the agent would otherwise stop.
 *
 * Neither interrupts a model call in flight. An instruction is "delivered"
 * only when Pi adds it to the conversation (its user `message_start`).
 */

import { appendFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const ENV_PI_STEER_FILE = "PHANTOMBOT_PI_STEER_FILE";

export type SteerMode = "steer" | "queue";
/**
 * pending: waiting for a Pi process to pick it up;
 * accepted: in Pi's queue, waiting for the next boundary;
 * delivered: added to the conversation the model sees;
 * undelivered: the turn ended first (the channel decides what happens next).
 */
export type SteerState = "pending" | "accepted" | "delivered" | "undelivered";

export interface SteerInstruction {
  id: string;
  mode: SteerMode;
  text: string;
  state: SteerState;
}

export type SteerListener = (item: SteerInstruction) => void;

/** The instructions of one turn, shared by the channel and the harness. */
export class TurnSteering {
  readonly items: SteerInstruction[] = [];
  private closed = false;
  private file: string | undefined;
  private seq = 0;
  private readonly listeners = new Set<SteerListener>();

  constructor(private readonly idPrefix = "s") {}

  get open(): boolean {
    return !this.closed;
  }

  subscribe(listener: SteerListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Add an instruction; undefined when the turn already ended. */
  add(mode: SteerMode, text: string): SteerInstruction | undefined {
    if (this.closed) return undefined;
    const item: SteerInstruction = { id: `${this.idPrefix}${++this.seq}`, mode, text, state: "pending" };
    this.items.push(item);
    this.emit(item);
    if (this.file) this.write(item);
    return item;
  }

  /** A Pi process starts: give it every instruction it has not yet seen. */
  attach(file: string): void {
    this.file = file;
    writeFileSync(file, "");
    for (const item of this.items) {
      if (item.state === "accepted") this.set(item, "pending");
      if (item.state === "pending") this.write(item);
    }
  }

  /** The Pi process ended: whatever it did not deliver goes back to pending. */
  detach(): void {
    const file = this.file;
    this.file = undefined;
    for (const item of this.items) if (item.state === "accepted") this.set(item, "pending");
    if (file) rmSync(file, { force: true });
  }

  /** Apply a state the extension reported. Delivered is final. */
  mark(id: string, state: SteerState): void {
    const item = this.items.find((i) => i.id === id);
    if (!item || item.state === "delivered" || item.state === state) return;
    this.set(item, state);
  }

  /** End of turn: no more additions. Returns the ones that never reached the model. */
  close(): SteerInstruction[] {
    this.closed = true;
    this.detach();
    const missed = this.items.filter((i) => i.state !== "delivered");
    for (const item of missed) this.set(item, "undelivered");
    return missed;
  }

  delivered(): SteerInstruction[] {
    return this.items.filter((i) => i.state === "delivered");
  }

  private set(item: SteerInstruction, state: SteerState): void {
    item.state = state;
    this.emit(item);
  }

  private write(item: SteerInstruction): void {
    try {
      appendFileSync(this.file!, JSON.stringify({ id: item.id, mode: item.mode, text: item.text }) + "\n");
    } catch {
      // Left pending: close() reports it undelivered.
    }
  }

  private emit(item: SteerInstruction): void {
    for (const l of this.listeners) {
      try {
        l({ ...item });
      } catch {
        // A listener must not break delivery.
      }
    }
  }
}

/** How delivered instructions are kept with the prompt in the transcript. */
export function steeringTranscriptText(userMessage: string, items: readonly SteerInstruction[]): string {
  if (!items.length) return userMessage;
  const lines = items.map((i) => `[${i.mode === "steer" ? "steer" : "follow-up"}] ${i.text}`);
  return `${userMessage}\n\n${lines.join("\n\n")}`;
}

function messageText(message: unknown): string | undefined {
  if (!message || typeof message !== "object") return undefined;
  const m = message as { role?: unknown; content?: unknown };
  if (m.role !== "user") return undefined;
  if (typeof m.content === "string") return m.content;
  if (!Array.isArray(m.content)) return undefined;
  return m.content
    .filter((c): c is { type: "text"; text: string } => c?.type === "text" && typeof c.text === "string")
    .map((c) => c.text)
    .join("\n");
}

/**
 * Inside the Pi child: read new inbox lines while the agent runs, hand them
 * to Pi's steer / follow-up queues and report each state on stdout.
 */
export function piSteeringExtension(
  pi: ExtensionAPI,
  file: string,
  writeJsonLine: (line: string) => void,
  read: (file: string) => string = (f) => readFileSync(f, "utf8"),
  pollMs = 150,
): void {
  let offset = 0;
  let running = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  const accepted: { id: string; text: string }[] = [];
  const report = (id: string, state: SteerState) =>
    writeJsonLine(JSON.stringify({ type: "phantombot_steer", id, state }) + "\n");

  const poll = () => {
    if (!running) return;
    let data: string;
    try {
      data = read(file);
    } catch {
      return;
    }
    const end = data.lastIndexOf("\n") + 1;
    if (end <= offset) return;
    const chunk = data.slice(offset, end);
    offset = end;
    for (const line of chunk.split("\n")) {
      if (!line.trim()) continue;
      let item: { id?: unknown; mode?: unknown; text?: unknown };
      try {
        item = JSON.parse(line);
      } catch {
        continue;
      }
      if (typeof item.id !== "string" || typeof item.text !== "string") continue;
      const id = item.id;
      const text = item.text;
      accepted.push({ id, text });
      report(id, "accepted");
      pi.sendUserMessage(text, { deliverAs: item.mode === "queue" ? "followUp" : "steer" });
    }
  };

  pi.on("agent_start", () => {
    running = true;
    poll();
    timer ??= setInterval(poll, pollMs);
    (timer as { unref?: () => void }).unref?.();
  });
  pi.on("message_start", (event) => {
    const text = messageText((event as { message?: unknown }).message);
    if (text === undefined) return;
    const index = accepted.findIndex((a) => a.text === text);
    if (index < 0) return;
    const [hit] = accepted.splice(index, 1);
    report(hit!.id, "delivered");
  });
  pi.on("agent_end", () => {
    running = false;
    if (timer) clearInterval(timer);
    timer = undefined;
    // Pi drains its queues before agent_end; anything left here missed the
    // run. The harness puts it back to pending and the channel decides.
    for (const a of accepted.splice(0)) report(a.id, "pending");
  });
}
