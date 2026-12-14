import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ModelStatus } from "../harnesses/types.ts";

export const ENV_PI_MODEL_STATUS = "PHANTOMBOT_PI_MODEL_STATUS";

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
  return undefined;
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
  const publish = (status: ModelStatus) => {
    const now = performance.now();
    if (status.phase === phase && now - lastSentAt < 250) return;
    phase = status.phase;
    lastSentAt = now;
    writeJsonLine(JSON.stringify({ type: "phantombot_model_status", status }) + "\n");
  };
  pi.on("before_provider_request", (event, ctx) => {
    const payload = record(event.payload);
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
    const reported = record(data?.timings)?.predicted_per_second;
    const estimated = event.provider === "basalt" && now - decodeStart >= 200
      ? decodeDeltas * 1000 / (now - decodeStart)
      : undefined;
    const status = parsePiModelStatus({ phase: nextPhase, tokensPerSecond: reported ?? estimated });
    if (status) publish(status);
  });
}
