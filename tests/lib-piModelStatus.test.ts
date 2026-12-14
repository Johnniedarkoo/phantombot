import { describe, expect, test } from "bun:test";
import { piModelStatusExtension } from "../src/lib/piModelStatus.ts";

type Handler = (event: any, ctx?: any) => unknown;

function harness(provider: string) {
  const handlers: Record<string, Handler> = {};
  const lines: any[] = [];
  const pi = { on: (name: string, fn: Handler) => { handlers[name] = fn; } } as any;
  piModelStatusExtension(pi, (line) => lines.push(JSON.parse(line).status));
  const model = { provider, api: "openai-completions", id: "m" };
  const request = () => handlers.before_provider_request!({ payload: { model: "m", stream: true } }, { model });
  const chunk = (data: unknown) => handlers.provider_stream_event!({ provider, api: "openai-completions", data });
  return { request, chunk, lines };
}

describe("piModelStatusExtension", () => {
  for (const provider of ["llamacpp", "basalt"]) {
    test(`${provider}: requests progress and reports prefill`, () => {
      const h = harness(provider);
      expect(h.request()).toMatchObject({ return_progress: true, timings_per_token: true });
      h.chunk({ prompt_progress: { total: 100, processed: 60, cache: 10, time_ms: 100 } });
      expect(h.lines.at(-1)).toEqual({ phase: "prefill", total: 100, processed: 60, cached: 10, tokensPerSecond: 500 });
    });
  }

  test("llamacpp: decode rate comes from per-token timings", () => {
    const h = harness("llamacpp");
    h.request();
    h.chunk({ choices: [{ delta: { content: "a" } }], timings: { predicted_per_second: 42 } });
    expect(h.lines.at(-1)).toEqual({ phase: "writing", tokensPerSecond: 42 });
  });

  test("basalt: decode rate is estimated from streamed deltas", async () => {
    const h = harness("basalt");
    h.request();
    h.chunk({ choices: [{ delta: { reasoning_content: "a" } }] });
    expect(h.lines.at(-1)).toEqual({ phase: "thinking", tokensPerSecond: undefined });
    for (let i = 0; i < 20; i++) h.chunk({ choices: [{ delta: { reasoning_content: "b" } }] });
    await Bun.sleep(260);
    h.chunk({ choices: [{ delta: { content: "c" } }] });
    const last = h.lines.at(-1);
    expect(last.phase).toBe("writing");
    expect(last.tokensPerSecond).toBeGreaterThan(40);
    expect(last.tokensPerSecond).toBeLessThan(100);
  });

  test("other providers are left alone", () => {
    const h = harness("openai");
    expect(h.request()).toBeUndefined();
    h.chunk({ prompt_progress: { total: 1, processed: 1, cache: 0, time_ms: 1 } });
    expect(h.lines).toEqual([]);
  });
});
