import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ContextUse, ModelStatus } from "../harnesses/types.ts";

export const ENV_PI_MODEL_STATUS = "PHANTOMBOT_PI_MODEL_STATUS";
/** Characters of the first user message that are earlier turns, not this one. */
export const ENV_PI_HISTORY_CHARS = "PHANTOMBOT_PI_HISTORY_CHARS";

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

function nonnegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** Rebuild the message from numeric fields and a fixed set of phases. */
export function parsePiModelStatus(value: unknown): ModelStatus | undefined {
  const status = record(value);
  if (!status) return;
  const { phase, processed, total, cached, tokensPerSecond } = status;
  if (phase === "waiting") return { phase };
  const rate = nonnegative(tokensPerSecond) && tokensPerSecond > 0 ? tokensPerSecond : undefined;
  if (phase === "prefill") {
    if (!nonnegative(processed) || !nonnegative(total) || !nonnegative(cached) ||
      processed > total || cached > total || ![processed, total, cached].every(Number.isSafeInteger)) return;
    return { phase, processed, total, cached, tokensPerSecond: rate };
  }
  if (phase === "thinking" || phase === "writing" || phase === "tool-call") {
    return { phase, tokensPerSecond: rate };
  }
  if (phase === "context") {
    const { system, history, turn, read, window } = record(status.context) ?? {};
    if (![system, history, turn].every((n) => nonnegative(n) && Number.isSafeInteger(n))) return;
    const context = { system, history, turn } as ContextUse;
    if (nonnegative(read) && Number.isSafeInteger(read)) context.read = read;
    if (nonnegative(window) && Number.isSafeInteger(window) && window > 0) context.window = window;
    return { phase, context };
  }
  return undefined;
}

/** What an image counts for in the split; its base64 text says nothing about tokens. */
const IMAGE_CHARS = 3000;

/** Characters of text the model reads in one message or content part. */
function textChars(value: unknown): number {
  if (typeof value === "string") return value.length;
  if (Array.isArray(value)) return value.reduce<number>((sum, item) => sum + textChars(item), 0);
  const part = record(value);
  if (!part) return 0;
  if (/image/.test(String(part.type ?? ""))) return IMAGE_CHARS;
  let sum = 0;
  for (const [key, item] of Object.entries(part)) {
    if (key !== "type" && key !== "role") sum += textChars(item);
  }
  return sum;
}

/** Characters per origin in a provider request (chat, responses and messages formats). */
export function requestShares(payload: unknown, historyChars: number): { system: number; history: number; turn: number } {
  const request = record(payload) ?? {};
  const shares = { system: textChars(request.system) + textChars(request.instructions), history: 0, turn: 0 };
  if (request.tools) shares.system += JSON.stringify(request.tools).length;
  const messages = Array.isArray(request.messages) ? request.messages : Array.isArray(request.input) ? request.input : [];
  let first = true;
  for (const message of messages) {
    const role = record(message)?.role;
    const chars = textChars(message);
    if (role === "system" || role === "developer") shares.system += chars;
    else if (first && role === "user") {
      first = false;
      shares.history = Math.min(historyChars, chars);
      shares.turn += chars - shares.history;
    } else shares.turn += chars;
  }
  return shares;
}

/** Local llama.cpp-compatible providers that stream `prompt_progress`. */
const PROGRESS_PROVIDERS = new Set(["llamacpp", "basalt"]);

/** The native Pi JSON child emits only the status, before normalizing away
 * llama.cpp's vendor-specific fields. Keep provider frames off stdout. */
export function piModelStatusExtension(pi: ExtensionAPI, writeJsonLine: (line: string) => void): void {
  let phase: ModelStatus["phase"] | undefined;
  let lastSentAt = 0;
  // Basalt sends decode timings only in its final chunk; it streams about one
  // token per delta, so estimate the live rate from deltas over time.
  let decodeStart: number | undefined;
  let decodeDeltas = 0;
  const historyChars = Number(process.env[ENV_PI_HISTORY_CHARS]) || 0;
  // The first request holds the system prompt, the history and the message.
  // Everything later requests add to that belongs to this turn.
  let shares: ReturnType<typeof requestShares> | undefined;
  let start: { system: number; history: number } | undefined;
  let promptTokens = 0;
  let window: number | undefined;
  let contextSentAt = 0;
  const publishContext = (total: number, read?: number, now = false) => {
    const chars = shares ? shares.system + shares.history + shares.turn : 0;
    if (!shares || !chars || !Number.isSafeInteger(total) || total <= 0) return;
    if (!now && performance.now() - contextSentAt < 250) return;
    contextSentAt = performance.now();
    start ??= {
      system: Math.round(total * shares.system / chars),
      history: Math.round(total * shares.history / chars),
    };
    const system = Math.min(start.system, total);
    const history = Math.min(start.history, total - system);
    const status = parsePiModelStatus({
      phase: "context",
      context: { system, history, turn: total - system - history, read, window },
    });
    if (status) writeJsonLine(JSON.stringify({ type: "phantombot_model_status", status }) + "\n");
  };
  const publish = (status: ModelStatus) => {
    const now = performance.now();
    if (status.phase === phase && now - lastSentAt < 250) return;
    phase = status.phase;
    lastSentAt = now;
    writeJsonLine(JSON.stringify({ type: "phantombot_model_status", status }) + "\n");
  };
  pi.on("before_provider_request", (event, ctx) => {
    const payload = record(event.payload);
    shares ??= requestShares(payload, historyChars);
    window = ctx.model?.contextWindow;
    promptTokens = 0;
    if (!PROGRESS_PROVIDERS.has(ctx.model?.provider ?? "") || ctx.model?.api !== "openai-completions" ||
      payload?.model !== ctx.model.id || payload.stream !== true) return;
    phase = undefined;
    decodeStart = undefined;
    decodeDeltas = 0;
    publish({ phase: "waiting" });
    return { ...payload, return_progress: true, timings_per_token: true };
  });
  pi.on("provider_stream_event", (event) => {
    if (!PROGRESS_PROVIDERS.has(event.provider) || event.api !== "openai-completions") return;
    const data = record(event.data);
    const progress = record(data?.prompt_progress);
    if (progress) {
      const { total, processed, cache: cached, time_ms: ms } = progress;
      const tokensPerSecond = nonnegative(processed) && nonnegative(cached) && nonnegative(ms) && ms > 0
        ? (processed - cached) * 1000 / ms
        : undefined;
      const status = parsePiModelStatus({ phase: "prefill", total, processed, cached, tokensPerSecond });
      if (status) publish(status);
      if (status?.phase === "prefill") {
        const done = status.processed >= status.total;
        publishContext(status.total, done ? undefined : status.processed, done || !promptTokens);
        promptTokens = status.total;
      }
      return;
    }
    const choice = Array.isArray(data?.choices) ? record(data.choices[0]) : undefined;
    const delta = record(choice?.delta);
    const nextPhase = delta?.content ? "writing"
      : delta?.reasoning_content || delta?.reasoning || delta?.reasoning_text ? "thinking"
      : delta?.tool_calls ? "tool-call" : undefined;
    if (!nextPhase) return;
    const now = performance.now();
    if (decodeStart === undefined) decodeStart = now;
    else decodeDeltas++;
    const timings = record(data?.timings);
    const reported = timings?.predicted_per_second;
    if (promptTokens) {
      publishContext(promptTokens + (nonnegative(timings?.predicted_n) ? timings.predicted_n : decodeDeltas + 1));
    }
    const estimated = event.provider === "basalt" && now - decodeStart >= 200
      ? decodeDeltas * 1000 / (now - decodeStart)
      : undefined;
    const status = parsePiModelStatus({ phase: nextPhase, tokensPerSecond: reported ?? estimated });
    if (status) publish(status);
  });
  // The provider's final count. For cloud models it is the only one.
  pi.on("message_end", (event) => {
    const message = record(event.message);
    const usage = message?.role === "assistant" ? record(message.usage) : undefined;
    if (!usage) return;
    const total = [usage.input, usage.cacheRead, usage.cacheWrite, usage.output]
      .reduce<number>((sum, n) => sum + (nonnegative(n) ? n : 0), 0);
    publishContext(total, undefined, true);
  });
}
