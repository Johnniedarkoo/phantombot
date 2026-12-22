import { afterEach, describe, expect, test } from "bun:test";
import { ENV_PI_HISTORY_CHARS, parsePiModelStatus, piModelStatusExtension, requestShares } from "../src/lib/piModelStatus.ts";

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

describe("context use", () => {
  afterEach(() => { delete process.env[ENV_PI_HISTORY_CHARS]; });
  const messages = [
    { role: "system", content: "s".repeat(600) },
    { role: "user", content: [{ type: "text", text: "h".repeat(300) + "m".repeat(100) }] },
  ];

  test("a request splits into system prompt with tools, earlier turns and this turn", () => {
    const tools = [{ name: "read" }];
    const later = [...messages, { role: "assistant", content: "ok" }, { role: "tool", content: "t".repeat(48) }];
    expect(requestShares({ messages: later, tools }, 300))
      .toEqual({ system: 600 + JSON.stringify(tools).length, history: 300, turn: 150 });
  });

  test("an image counts for a fixed size, not for its base64 text", () => {
    const image = { type: "image_url", image_url: { url: `data:image/png;base64,${"A".repeat(900_000)}` } };
    expect(requestShares({ messages: [{ role: "user", content: [{ type: "text", text: "look" }, image] }] }, 0).turn).toBeLessThan(5000);
  });

  test("the total is the backend's count and only this turn grows", async () => {
    process.env[ENV_PI_HISTORY_CHARS] = "300";
    const handlers: Record<string, Handler> = {};
    const seen: any[] = [];
    piModelStatusExtension({ on: (name: string, fn: Handler) => { handlers[name] = fn; } } as any, (line) => {
      const { status } = JSON.parse(line);
      if (status.phase === "context") seen.push(status.context);
    });
    const model = { provider: "llamacpp", api: "openai-completions", id: "m", contextWindow: 2000 };
    const request = (list: unknown[]) => handlers.before_provider_request!({ payload: { model: "m", stream: true, messages: list } }, { model });
    const chunk = (data: unknown) => handlers.provider_stream_event!({ provider: "llamacpp", api: "openai-completions", data });
    request(messages);
    chunk({ prompt_progress: { total: 500, processed: 200, cache: 0, time_ms: 10 } });
    expect(seen.at(-1)).toEqual({ system: 300, history: 150, turn: 50, read: 200, window: 2000 });
    chunk({ prompt_progress: { total: 500, processed: 500, cache: 0, time_ms: 20 } });
    expect(seen.at(-1)).toEqual({ system: 300, history: 150, turn: 50, window: 2000 });
    await Bun.sleep(260);
    chunk({ choices: [{ delta: { content: "a" } }], timings: { predicted_n: 40, predicted_per_second: 42 } });
    expect(seen.at(-1)).toMatchObject({ system: 300, history: 150, turn: 90 });
    request([...messages, { role: "tool", content: "t".repeat(9000) }]);
    chunk({ prompt_progress: { total: 1500, processed: 1500, cache: 540, time_ms: 20 } });
    expect(seen.at(-1)).toMatchObject({ system: 300, history: 150, turn: 1050 });
    handlers.message_end!({ message: { role: "assistant", usage: { input: 100, cacheRead: 1400, cacheWrite: 0, output: 60 } } });
    expect(seen.at(-1)).toMatchObject({ system: 300, history: 150, turn: 1110 });
  });

  test("a line with bad numbers is dropped", () => {
    expect(parsePiModelStatus({ phase: "context", context: { system: 1, history: -1, turn: 2 } })).toBeUndefined();
    expect(parsePiModelStatus({ phase: "context", context: { system: 1, history: 1, turn: "2" } })).toBeUndefined();
  });
});
