/**
 * Web channel HTTP server: the phone PWA plus a tiny JSON + SSE API.
 *
 *   GET  /                    the app (embedded, or `app_dir` when configured)
 *   GET  /api/info            persona, login, whether voice is available
 *   GET  /api/history         recent turns of this login's conversation
 *   GET  /api/events          SSE: `snapshot` first, then live WebEvents
 *   POST /api/message         multipart: text + image files → turn / command
 *   POST /api/voice           multipart: audio → transcript → turn
 *                             (`mode=transcribe`: transcript only, no turn)
 *   POST /api/speech          JSON { text } → one sentence as audio (configured TTS)
 *   GET  /api/status          { checks: [{ name, ok }] }: model and voice servers up?
 *   POST /api/clientlog       JSON { event, detail } → one line in the daemon log
 *   POST /api/presence        JSON { visible } → whether the app is on screen
 *   POST /api/stop            abort the turn in flight
 *   GET  /api/file/<name>     an image this conversation uploaded
 *   GET  /api/push/key        the server's Web Push public key
 *   POST /api/push/subscribe  JSON PushSubscription → stored for this login
 *   POST /api/push/unsubscribe JSON { endpoint } → removed
 *
 * Binds loopback only and trusts the Tailscale identity Serve attaches
 * (auth.ts). One conversation per login. See docs/web-channel.md.
 */

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";

import type { Config, WebChannelSettings } from "../../config.ts";
import type { Harness, HarnessChunk } from "../../harnesses/types.ts";
import { sttSupport, synthesize, transcribe, ttsSupport } from "../../lib/audio.ts";
import type { WriteSink } from "../../lib/io.ts";
import { launcherInferenceRoute } from "../../lib/launcherBackend.ts";
import { log } from "../../lib/logger.ts";
import { DEFAULT_STT_TIMEOUT_MS } from "../../lib/voice.ts";
import type { MemoryStore } from "../../memory/store.ts";
import type { TurnInput } from "../../orchestrator/turn.ts";
import { voiceUnavailableMessage } from "../core/prompts.ts";
import { inboxDir } from "../telegram/parse.ts";
import { isKnownCommand, isUnknownCommand, unknownCommandReply } from "../../tui/slash.ts";
import { EMBEDDED_APP } from "./assets.ts";
import { authorizeWebRequest, isForeignWrite } from "./auth.ts";
import {
  addSubscription,
  loadOrCreateVapidKeys,
  parseSubscription,
  pushToAll,
  type PushFetch,
  readSubscriptions,
  removeSubscription,
} from "./push.ts";
import { MAX_FACT_CHARS, OwnerMemory } from "./memory.ts";
import { chatModelId, chatSlot, personaStamp, ReadAhead } from "./readAhead.ts";
import { MAX_QUERY_CHARS, readChat, searchableChats, searchChats } from "./search.ts";
import {
  createWebSession,
  harnessTextFor,
  webConversationKey,
  type WebEvent,
  type WebSession,
} from "./session.ts";

export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
export const MAX_IMAGES = 6;
/** One read-aloud request is one sentence or line of a reply. */
export const MAX_SPEECH_CHARS = 1000;
export const MAX_AUDIO_BYTES = 25 * 1024 * 1024;
/** Length of the reply excerpt in a "reply finished" push. */
export const REPLY_PUSH_CHARS = 160;

/** Plain-text start of a reply for a notification body. */
export function replyExcerpt(text: string, max = REPLY_PUSH_CHARS): string {
  const plain = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*_`#>|~]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return plain.length > max ? `${plain.slice(0, max - 1).trimEnd()}…` : plain;
}
const SSE_PING_MS = 20_000;
/** How often an open app looks for messages saved by another process. */
const HISTORY_CHECK_MS = 2_000;
const FILE_NAME = /^[0-9a-f]{16}\.(jpg|png|gif|webp|heic)$/;

const IMAGE_EXT: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/heic": "heic",
};

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".webmanifest": "application/manifest+json",
  ".json": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".heic": "image/heic",
};

export interface WebServerInput {
  config: Config;
  persona: string;
  agentDir: string;
  harnesses: Harness[];
  memory: MemoryStore;
  settings: WebChannelSettings;
  signal: AbortSignal;
  out?: WriteSink;
  err?: WriteSink;
  /** Test seams. */
  runTurnImpl?: (input: TurnInput) => AsyncIterable<HarnessChunk>;
  inboxRoot?: (conversation: string) => string;
  transcribeImpl?: typeof transcribe;
  sttSupportImpl?: typeof sttSupport;
  synthesizeImpl?: typeof synthesize;
  ttsSupportImpl?: typeof ttsSupport;
  pushFetch?: PushFetch;
  /** Test seam for the /api/status probes. */
  statusFetch?: typeof fetch;
  /** Test seam for the Server Launcher backend route. */
  launcherRoute?: () => Promise<"llamacpp" | "basalt" | "deferred">;
  /** Port override (tests pass 0 for an ephemeral port). */
  port?: number;
  /** Called once the socket is listening, with the bound port. */
  onListening?: (port: number) => void;
}

/** How long one /api/status probe may take. */
const STATUS_TIMEOUT_MS = 3000;

/** How often to see whether the chat's prompt has to be read again. */
const READ_AHEAD_CHECK_EVERY = 5; // seconds

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

/**
 * Build the request handler. Separated from `Bun.serve` so tests can drive it
 * with plain Requests and a fake remote address.
 */
export function createWebHandler(input: Omit<WebServerInput, "signal" | "port" | "onListening">) {
  const sessions = new Map<string, WebSession>();
  const inboxFor = input.inboxRoot ?? ((c: string) => inboxDir(c));
  const doTranscribe = input.transcribeImpl ?? transcribe;
  const doSttSupport = input.sttSupportImpl ?? sttSupport;
  const doSynthesize = input.synthesizeImpl ?? synthesize;
  const doTtsSupport = input.ttsSupportImpl ?? ttsSupport;
  const doStatusFetch = input.statusFetch ?? fetch;

  /** GET a URL with a short deadline: did it answer 2xx, and with what JSON. */
  async function probe(url: string): Promise<{ ok: boolean; body?: unknown }> {
    try {
      const r = await doStatusFetch(url, { signal: AbortSignal.timeout(STATUS_TIMEOUT_MS) });
      const body: unknown = await r.json().catch(() => undefined);
      return { ok: r.ok, body };
    } catch {
      return { ok: false };
    }
  }

  /**
   * The model check follows Server Launcher: while Basalt owns the GPU the
   * configured (llama.cpp) URL is down by design, so Basalt's readiness
   * stands in for it, and a transition reports not ok.
   */
  async function modelProbe(url: string): Promise<{ ok: boolean; basalt?: true }> {
    const route = await (input.launcherRoute ?? launcherInferenceRoute)().catch(() => "deferred" as const);
    if (route === "basalt") return { ok: true, basalt: true };
    if (route === "deferred") return { ok: false };
    return probe(url);
  }

  /**
   * Are the servers behind a reply up? The model's health URL when one is
   * configured, and a local (keyless) OpenAI-compatible voice endpoint's
   * `/models`: reachable means voice input works; voice output needs its
   * model in that list when the endpoint returns one. The model's check says
   * which one the chat uses; Basalt serves its own, so there it does not.
   */
  async function backendStatus(): Promise<{ checks: { name: string; ok: boolean; model?: string }[] }> {
    const checks: { name: string; ok: boolean; model?: string }[] = [];
    const modelUrl = input.settings.modelStatusUrl;
    const oc = input.config.voice.provider === "openai-compatible" && input.config.voice.openaiCompatible?.keyEnv === ""
      ? input.config.voice.openaiCompatible
      : undefined;
    const [model, voice, stt, tts] = await Promise.all([
      modelUrl ? modelProbe(modelUrl) : undefined,
      oc ? probe(`${oc.baseUrl.replace(/\/+$/, "")}/models`) : undefined,
      doSttSupport(input.config),
      doTtsSupport(input.config),
    ]);
    if (model) {
      const id = model.basalt ? undefined : input.harnesses[0]?.modelInfo?.().model.replace(/^.*\/|:[a-z]+$/g, "");
      checks.push({ name: "model", ok: model.ok, ...(id && !id.startsWith("(") ? { model: id } : {}) });
    }
    if (voice && stt.ok) checks.push({ name: "voice input", ok: voice.ok });
    if (voice && tts.ok) {
      const data = (voice.body as { data?: unknown } | undefined)?.data;
      const ids = Array.isArray(data) ? data.map((m) => (m as { id?: unknown })?.id) : undefined;
      checks.push({ name: "voice output", ok: voice.ok && (!ids || ids.includes(oc!.ttsModel)) });
    }
    return { checks };
  }

  /** Read-aloud with the persona's own voice: one short piece of a reply. */
  async function speech(req: Request): Promise<Response> {
    const body = (await req.json().catch(() => ({}))) as { text?: unknown };
    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (!text) return json({ error: "text is empty" }, 400);
    if (text.length > MAX_SPEECH_CHARS) return json({ error: "text too long" }, 413);
    // A sentence the app no longer wants (read-aloud stopped, new reply) is
    // cancelled upstream too, so it does not hold up the next one.
    const cancellable = ((url: string | URL | Request, init?: RequestInit) =>
      fetch(url, {
        ...init,
        signal: init?.signal ? AbortSignal.any([init.signal, req.signal]) : req.signal,
      })) as typeof fetch;
    const r = await doSynthesize(input.config, text, cancellable);
    if (req.signal.aborted) return new Response(null, { status: 499 });
    if (!r.ok) {
      log.warn("web: speech synthesis failed", { error: r.error });
      return json({ error: "speech synthesis failed" }, 502);
    }
    return new Response(new Uint8Array(r.audio.data), {
      headers: { "content-type": r.audio.mime, "cache-control": "no-store" },
    });
  }

  /**
   * Whether each login's app is on screen. A login counts as away when the
   * app said it was hidden, or when no event stream is open (closed app).
   */
  const hidden = new Set<string>();
  /** Client time of the newest presence report: iOS can deliver a "hidden"
   * beacon late, after the "visible" one sent on return. */
  const presenceAt = new Map<string, number>();
  const openStreams = new Map<string, number>();
  const away = (login: string) => hidden.has(login) || (openStreams.get(login) ?? 0) === 0;

  /** A reply that finished while the app was away arrives as a push. */
  function pushReplyIfAway(login: string, text: string): void {
    if (!input.settings.pushNotifications || !text.trim() || !away(login)) return;
    const body = replyExcerpt(text);
    void pushToAll(
      input.agentDir,
      { title: input.persona, body, url: "./" },
      {
        login,
        ...(input.settings.pushSubject ? { subject: input.settings.pushSubject } : {}),
        ...(input.pushFetch ? { fetchImpl: input.pushFetch } : {}),
      },
    ).then((r) => {
      if (r.delivered > 0) log.info("web push: reply sent while away", { persona: input.persona, login });
    });
  }

  // Facts belong to the persona, not to a login: only a single owner may see them.
  const ownerMemory =
    input.settings.allowedLogins.length === 1 && input.config.memoryDbPath
      ? new OwnerMemory({ config: input.config, persona: input.persona, memory: input.memory })
      : undefined;

  async function ownerMemoryApi(what: string, req: Request, login: string): Promise<Response> {
    if (!ownerMemory) return json({ error: "not found" }, 404);
    const body = ((await req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
    const str = (v: unknown) => (typeof v === "string" ? v : "");
    const chats = chatsOf(login);
    if (what === "") {
      return json(await ownerMemory.list({ query: str(body.query), group: str(body.group), offset: Number(body.offset) || 0 }, chats));
    }
    if (what === "/similar") return json({ items: await ownerMemory.similar(str(body.ref), chats) });
    if (what === "/shown") return json(await ownerMemory.shown(Number(body.turn) || 0, chats));
    if (what !== "/change") return json({ error: "not found" }, 404);
    const action = (["forget", "restore", "correct", "confirm"] as const).find((a) => a === body.action);
    const text = str(body.text).replace(/\s+/g, " ").trim();
    if (!action || (action === "correct" && (!text || text.length > MAX_FACT_CHARS))) return json({ error: "bad request" }, 400);
    const item = await ownerMemory.change(str(body.ref), action, text, chats);
    if (item === undefined) return json({ error: "not found" }, 404);
    log.info("web: memory changed by the owner", { persona: input.persona, action });
    return json({ item });
  }

  const sessionFor = (login: string): WebSession => {
    let s = sessions.get(login);
    if (!s) {
      s = createWebSession({
        config: input.config,
        persona: input.persona,
        agentDir: input.agentDir,
        login,
        harnesses: input.harnesses,
        memory: input.memory,
        inboxDir: inboxFor(webConversationKey(login)),
        ownerMemory,
        ...(input.runTurnImpl ? { runTurnImpl: input.runTurnImpl } : {}),
      });
      sessions.set(login, s);
      s.subscribe((e: WebEvent) => {
        if (e.type === "done") pushReplyIfAway(login, e.text);
        if (e.type === "turn.start") {
          void readAhead?.turn(s!).catch((error) => log.debug("web: read ahead", { error: (error as Error).message }));
        }
      });
    }
    return s;
  };

  const chatsOf = (login: string) => searchableChats(input.config, input.persona, login, input.settings.allowedLogins);

  const readAhead = startReadAhead();
  function startReadAhead(): ReadAhead | undefined {
    if (!input.settings.readAhead) return undefined;
    const url = input.settings.modelStatusUrl;
    const model = chatModelId(input.config);
    if (!url || !model) {
      log.warn("web: read_ahead needs model_status_url, llamacpp_slots and one llama.cpp model", { persona: input.persona });
      return undefined;
    }
    const launcher = input.launcherRoute ?? launcherInferenceRoute;
    const logins = input.settings.allowedLogins;
    return new ReadAhead({
      persona: () => personaStamp(input.agentDir),
      slot: async () => {
        if ((await launcher().catch(() => "deferred")) !== "llamacpp") return undefined;
        return chatSlot(async (u) => (await probe(u)).body, url, model);
      },
      // With several people it is only known whose chat to read once one writes.
    }, logins.length === 1 ? sessionFor(logins[0]!.toLowerCase()) : undefined);
  }

  async function staticFile(path: string): Promise<Response> {
    const name = path === "/" ? "index.html" : path.slice(1);
    const type = CONTENT_TYPES[extname(name)] ?? "application/octet-stream";
    const headers = { "content-type": type, "cache-control": "no-cache" };
    if (input.settings.appDir) {
      const root = resolve(input.settings.appDir);
      const full = resolve(root, name);
      if (full.startsWith(root) && existsSync(full)) {
        return new Response(await readFile(full), { headers });
      }
    }
    const body = EMBEDDED_APP[name];
    if (body === undefined) return new Response("not found", { status: 404 });
    return new Response(body, { headers });
  }

  function events(session: WebSession, login: string, signal: AbortSignal): Response {
    const enc = new TextEncoder();
    let open = true;
    openStreams.set(login, (openStreams.get(login) ?? 0) + 1);
    const closed = () => {
      if (!open) return;
      open = false;
      openStreams.set(login, Math.max(0, (openStreams.get(login) ?? 1) - 1));
    };
    let unsubscribe = () => {};
    let ping: ReturnType<typeof setInterval> | undefined;
    let watch: ReturnType<typeof setInterval> | undefined;
    const checkHistory = () => {
      session.checkHistory().catch((e) => log.debug("web: history check failed", { error: (e as Error).message }));
    };
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const send = (event: string, data: unknown) => {
          try {
            controller.enqueue(enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
          } catch {
            /* stream closed */
          }
        };
        send("snapshot", { turn: session.snapshot() ?? null, context: session.context() ?? null, preparing: session.preparing() ?? null });
        unsubscribe = session.subscribe((e: WebEvent) => send(e.type, e));
        // Notifications are saved by another process, and iOS does not reliably
        // tell an open app that a push arrived.
        checkHistory();
        watch = setInterval(checkHistory, HISTORY_CHECK_MS);
        ping = setInterval(() => {
          try {
            controller.enqueue(enc.encode(`: ping\n\n`));
          } catch {
            /* closed */
          }
        }, SSE_PING_MS);
        signal.addEventListener("abort", () => {
          closed();
          unsubscribe();
          if (ping) clearInterval(ping);
          if (watch) clearInterval(watch);
          try {
            controller.close();
          } catch {
            /* already closed */
          }
        });
      },
      cancel() {
        closed();
        unsubscribe();
        if (ping) clearInterval(ping);
        if (watch) clearInterval(watch);
      },
    });
    return new Response(stream, {
      headers: {
        "content-type": "text/event-stream",
        "cache-control": "no-store",
        "x-accel-buffering": "no",
      },
    });
  }

  async function saveImages(conversation: string, files: Blob[]): Promise<{ names: string[]; paths: string[] } | Response> {
    if (files.length > MAX_IMAGES) return json({ error: `at most ${MAX_IMAGES} images` }, 413);
    const dir = inboxFor(conversation);
    const names: string[] = [];
    const paths: string[] = [];
    for (const f of files) {
      const ext = IMAGE_EXT[f.type.toLowerCase()];
      if (!ext) return json({ error: `unsupported image type ${f.type || "(none)"}` }, 415);
      if (f.size > MAX_IMAGE_BYTES) return json({ error: "image too large (max 20 MB)" }, 413);
      const data = Buffer.from(await f.arrayBuffer());
      const name = `${createHash("sha256").update(data).digest("hex").slice(0, 16)}.${ext}`;
      await mkdir(dir, { recursive: true });
      const path = join(dir, name);
      await writeFile(path, data);
      names.push(name);
      paths.push(path);
    }
    return { names, paths };
  }

  async function message(session: WebSession, req: Request): Promise<Response> {
    let form: Awaited<ReturnType<Request["formData"]>>;
    try {
      form = await req.formData();
    } catch {
      return json({ error: "expected multipart form data" }, 400);
    }
    const text = String(form.get("text") ?? "");
    const files = form.getAll("image").filter((v) => typeof v !== "string") as unknown as Blob[];

    // Slash commands run ahead of the turn — /stop must work while one is in flight.
    const trimmed = text.trim();
    if (files.length === 0 && trimmed.startsWith("/")) {
      if (isUnknownCommand(trimmed)) {
        const reply = unknownCommandReply(trimmed);
        session.notice(reply);
        return json({ command: true, reply });
      }
      if (isKnownCommand(trimmed)) {
        const reply = await session.command(trimmed);
        if (reply !== null) return json({ command: true, reply });
      }
    }
    if (trimmed.length === 0 && files.length === 0) return json({ error: "empty message" }, 400);
    if (session.busy) return json({ error: "busy", busy: true }, 409);

    const saved = await saveImages(session.conversation, files);
    if (saved instanceof Response) return saved;
    const dictated = form.get("dictated") === "1";
    const turnId = session.startTurn(
      { text: trimmed, images: saved.names, ...(dictated ? { voice: true } : {}) },
      harnessTextFor(trimmed, saved.paths, { dictated, spoken: form.get("spoken") === "1" }),
      saved.paths,
    );
    if (!turnId) return json({ error: "busy", busy: true }, 409);
    return json({ turnId }, 202);
  }

  async function voice(session: WebSession, req: Request): Promise<Response> {
    const stt = await doSttSupport(input.config);
    if (!stt.ok) return json({ error: voiceUnavailableMessage(stt) }, 503);
    let form: Awaited<ReturnType<Request["formData"]>>;
    try {
      form = await req.formData();
    } catch {
      return json({ error: "expected multipart form data" }, 400);
    }
    // Transcribe-only puts the text in the composer for editing; it starts
    // no turn, so it may run while one is in flight.
    const transcribeOnly = form.get("mode") === "transcribe";
    if (!transcribeOnly && session.busy) return json({ error: "busy", busy: true }, 409);
    const audio = form.get("audio");
    if (!audio || typeof audio === "string") return json({ error: "no audio" }, 400);
    if (audio.size > MAX_AUDIO_BYTES) return json({ error: "recording too large" }, 413);
    // Multipart parsers may type a .webm/.mp4 recording as video/*; it is audio.
    const mime = (audio.type || "audio/webm").split(";")[0]!.trim().replace(/^video\//, "audio/");
    const timeout = input.config.voice.sttTimeoutMs ?? DEFAULT_STT_TIMEOUT_MS;
    let result: Awaited<ReturnType<typeof transcribe>>;
    try {
      result = await Promise.race([
        doTranscribe(input.config, Buffer.from(await audio.arrayBuffer()), mime),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error("transcription timed out")), timeout)),
      ]);
    } catch (e) {
      log.error("web: STT error", { error: (e as Error).message });
      return json({ error: "Something went wrong transcribing that — please try again or type it." }, 502);
    }
    if (!result.ok || result.text.trim().length === 0) {
      if (!result.ok) log.error("web: STT failed", { error: result.error });
      return json({ error: "I couldn't make out that recording — please try again or type it." }, 422);
    }
    const transcript = result.text.trim();
    if (transcribeOnly) return json({ transcript });
    const turnId = session.startTurn(
      { text: transcript, images: [], voice: true },
      harnessTextFor(transcript, [], { dictated: true, spoken: form.get("spoken") === "1" }),
    );
    if (!turnId) return json({ error: "busy", busy: true }, 409);
    return json({ turnId, transcript }, 202);
  }

  async function file(session: WebSession, name: string): Promise<Response> {
    if (!FILE_NAME.test(name)) return new Response("not found", { status: 404 });
    const path = join(inboxFor(session.conversation), name);
    if (!existsSync(path)) return new Response("not found", { status: 404 });
    return new Response(await readFile(path), {
      headers: {
        "content-type": CONTENT_TYPES[extname(name)] ?? "application/octet-stream",
        "cache-control": "private, max-age=31536000, immutable",
      },
    });
  }

  async function readJson(req: Request): Promise<unknown> {
    try {
      return await req.json();
    } catch {
      return undefined;
    }
  }

  async function push(login: string, req: Request, path: string): Promise<Response> {
    if (!input.settings.pushNotifications) return json({ error: "push notifications are off" }, 404);
    if (path === "/api/push/key") {
      const keys = await loadOrCreateVapidKeys(input.agentDir);
      return json({ publicKey: keys.publicKey });
    }
    const body = (await readJson(req)) as { endpoint?: unknown } | undefined;
    if (path === "/api/push/subscribe") {
      const sub = parseSubscription(body);
      if (typeof sub === "string") return json({ error: sub }, 400);
      // Keys must exist before a subscription can be used to send.
      await loadOrCreateVapidKeys(input.agentDir);
      await addSubscription(input.agentDir, login, sub);
      log.info("web push: subscribed", { persona: input.persona, login, host: new URL(sub.endpoint).host });
      return json({ subscribed: true });
    }
    if (typeof body?.endpoint !== "string") return json({ error: "missing endpoint" }, 400);
    const removed = await removeSubscription(input.agentDir, login, body.endpoint);
    return json({ removed });
  }

  return Object.assign(handle, { readAhead });

  async function handle(req: Request, remoteAddress: string | undefined): Promise<Response> {
    const auth = authorizeWebRequest({
      remoteAddress,
      headers: req.headers,
      allowedLogins: input.settings.allowedLogins,
      devLogin: process.env.PHANTOMBOT_WEB_DEV_LOGIN,
    });
    if (!auth.ok) {
      log.warn("web: request refused", { reason: auth.reason, path: new URL(req.url).pathname });
      return new Response("forbidden", { status: auth.status });
    }
    const url = new URL(req.url);
    const path = url.pathname;
    if (isForeignWrite(req)) {
      log.warn("web: request refused", { reason: "sent by another page", path, origin: req.headers.get("origin") });
      return new Response("forbidden", { status: 403 });
    }
    const session = sessionFor(auth.login);
    try {
      if (req.method === "GET" && !path.startsWith("/api/")) return await staticFile(path);
      if (req.method === "GET" && path === "/api/info") {
        const stt = await doSttSupport(input.config);
        const tts = await doTtsSupport(input.config);
        const pushOn = input.settings.pushNotifications === true;
        const subscribed = pushOn
          ? (await readSubscriptions(input.agentDir)).some((s) => s.login === auth.login.toLowerCase())
          : false;
        return json({
          persona: input.persona,
          login: auth.login,
          voice: stt.ok,
          speech: tts.ok,
          push: pushOn,
          pushSubscribed: subscribed,
          memory: ownerMemory !== undefined,
          maxImages: MAX_IMAGES,
          maxImageBytes: MAX_IMAGE_BYTES,
        });
      }
      if (req.method === "GET" && path === "/api/status") return json(await backendStatus());
      // POST: what someone looks for does not belong in an address.
      if (req.method === "POST" && path === "/api/search") {
        const body = (await req.json().catch(() => ({}))) as { query?: unknown; before?: unknown };
        const query = typeof body.query === "string" ? body.query : "";
        if (query.length > MAX_QUERY_CHARS) return json({ error: "query too long" }, 413);
        const before = typeof body.before === "number" ? body.before : undefined;
        return json(await searchChats(input.memory, input.persona, chatsOf(auth.login), query, before));
      }
      if (req.method === "POST" && /^\/api\/memory(\/|$)/.test(path)) {
        return await ownerMemoryApi(path.slice("/api/memory".length), req, auth.login);
      }
      if (req.method === "GET" && path === "/api/history" && url.searchParams.has("chat")) {
        const chat = url.searchParams.get("chat");
        const conversation = chat === "web" || chat === "telegram" ? chatsOf(auth.login)[chat] : undefined;
        const kind = (["around", "before", "after"] as const).find((k) => url.searchParams.has(k));
        const id = Number(kind && url.searchParams.get(kind));
        if (!conversation || !kind || !Number.isSafeInteger(id)) return json({ error: "not found" }, 404);
        const place = kind === "around" ? { around: id } : kind === "before" ? { before: id } : { after: id };
        return json(await readChat(input.memory, input.persona, conversation, place));
      }
      if (req.method === "GET" && path === "/api/history") {
        const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit")) || 60));
        return json({ messages: await session.history(limit) });
      }
      if (req.method === "GET" && path === "/api/events") return events(session, auth.login, req.signal);
      if (req.method === "GET" && path.startsWith("/api/file/")) {
        return await file(session, decodeURIComponent(path.slice("/api/file/".length)));
      }
      // Sending something is proof the app is on screen.
      if (req.method === "POST" && (path === "/api/message" || path === "/api/voice")) hidden.delete(auth.login);
      if (req.method === "POST" && path === "/api/message") return await message(session, req);
      if (req.method === "POST" && path === "/api/voice") return await voice(session, req);
      if (req.method === "POST" && path === "/api/speech") return await speech(req);
      if (req.method === "POST" && path === "/api/clientlog") {
        // The phone app's own problems (e.g. read-aloud playback), for debugging.
        const body = (await req.json().catch(() => ({}))) as { event?: unknown; detail?: unknown };
        log.warn("web: client reported", {
          login: auth.login,
          event: String(body.event ?? "").slice(0, 80),
          detail: String(body.detail ?? "").slice(0, 300),
        });
        return json({ ok: true });
      }
      if (req.method === "POST" && path === "/api/presence") {
        const body = (await req.json().catch(() => ({}))) as { visible?: unknown; at?: unknown };
        const at = typeof body.at === "number" ? body.at : Date.now();
        if (at < (presenceAt.get(auth.login) ?? 0)) return json({ ok: true, stale: true });
        presenceAt.set(auth.login, at);
        const wasHidden = hidden.has(auth.login);
        if (body.visible === false) hidden.add(auth.login);
        else hidden.delete(auth.login);
        if (wasHidden !== hidden.has(auth.login)) {
          log.info("web: app presence", { login: auth.login, visible: !hidden.has(auth.login) });
        }
        return json({ ok: true });
      }
      if (
        (req.method === "GET" && path === "/api/push/key") ||
        (req.method === "POST" && (path === "/api/push/subscribe" || path === "/api/push/unsubscribe"))
      ) {
        return await push(auth.login, req, path);
      }
      if (req.method === "POST" && path === "/api/stop") return json({ stopped: session.stop("stop") });
      if (req.method === "POST" && path === "/api/steer") {
        hidden.delete(auth.login);
        const body = (await req.json().catch(() => ({}))) as { text?: unknown; mode?: unknown };
        const text = typeof body.text === "string" ? body.text : "";
        const mode = body.mode === "queue" ? "queue" : "steer";
        if (!text.trim()) return json({ status: "rejected", reason: "empty message" }, 400);
        if (text.trim().startsWith("/")) return json({ status: "rejected", reason: "commands cannot be steered" }, 400);
        const result = session.steer(mode, text);
        return json(result, result.status === "rejected" ? 409 : 202);
      }
      return json({ error: "not found" }, 404);
    } catch (e) {
      log.error("web: request failed", { path, error: (e as Error).message });
      return json({ error: "internal error" }, 500);
    }
  };
}

/**
 * Run the web listener until `signal` aborts. Never throws for a bind
 * failure: the error is reported and the promise resolves, so a busy port
 * cannot take the Telegram/PhantomChat listeners down with it.
 */
export async function runWebServer(input: WebServerInput): Promise<void> {
  const err = input.err ?? process.stderr;
  const handle = createWebHandler(input);
  let server: ReturnType<typeof Bun.serve>;
  try {
    server = Bun.serve({
      hostname: input.settings.host,
      port: input.port ?? input.settings.port,
      // SSE streams are long-lived; pings keep proxies happy instead.
      idleTimeout: 0,
      fetch(req, srv) {
        return handle(req, srv.requestIP(req)?.address);
      },
    });
  } catch (e) {
    err.write(
      `warning: web channel for '${input.persona}' could not listen on ${input.settings.host}:${input.settings.port}: ${(e as Error).message}\n`,
    );
    return;
  }
  const port = server.port ?? input.settings.port;
  log.info("web: listening", { persona: input.persona, host: input.settings.host, port });
  input.out?.write(`web channel for '${input.persona}' on http://${input.settings.host}:${port}\n`);
  input.onListening?.(port);
  // While a model loads its owner is probably waiting: look every second.
  let beat = 0;
  const tick = () => {
    if (beat++ % READ_AHEAD_CHECK_EVERY && !handle.readAhead?.loading) return;
    handle.readAhead?.tick().catch((e) => log.debug("web: read ahead", { error: (e as Error).message }));
  };
  const ticker = handle.readAhead ? setInterval(tick, 1000) : undefined;
  tick();
  await new Promise<void>((done) => {
    if (input.signal.aborted) return done();
    input.signal.addEventListener("abort", () => done(), { once: true });
  });
  clearInterval(ticker);
  server.stop(true);
}
