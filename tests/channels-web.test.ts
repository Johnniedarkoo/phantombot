import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildWebChannelConfig, type Config, type WebChannelSettings } from "../src/config.ts";
import { authorizeWebRequest, isLoopbackAddress } from "../src/channels/web/auth.ts";
import { createWebHandler, runWebServer } from "../src/channels/web/server.ts";
import {
  createWebSession,
  DICTATED_NOTE,
  harnessTextFor,
  SPOKEN_NOTE,
  webConversationKey,
  type WebHistoryMessage,
} from "../src/channels/web/session.ts";
import { EMBEDDED_APP } from "../src/channels/web/assets.ts";
import type { HarnessChunk } from "../src/harnesses/types.ts";
import { openMemoryStore, type MemoryStore } from "../src/memory/store.ts";
import type { TurnInput } from "../src/orchestrator/turn.ts";

let workdir: string;
let memory: MemoryStore;

beforeEach(async () => {
  workdir = await mkdtemp(join(tmpdir(), "phantombot-web-"));
  memory = await openMemoryStore(":memory:");
});
afterEach(async () => {
  await memory.close();
  await rm(workdir, { recursive: true, force: true });
});

const config = (): Config =>
  ({
    defaultPersona: "tester",
    harnessIdleTimeoutMs: 5_000,
    harnessHardTimeoutMs: 5_000,
    harnessStartupTimeoutMs: 5_000,
    personasDir: join(workdir, "personas"),
    memoryDbPath: join(workdir, "memory.sqlite"),
    configPath: join(workdir, "config.toml"),
    harnesses: { chain: ["pi"], pi: { bin: "pi", maxPayloadBytes: 1_000_000 } },
    channels: {},
    embeddings: { provider: "none" },
    retrieval: undefined,
    voice: { provider: "none" },
  }) as unknown as Config;

const settings: WebChannelSettings = {
  host: "127.0.0.1",
  port: 0,
  allowedLogins: ["Owner@github"],
};

const LOOP = "127.0.0.1";
const OWNER = { "tailscale-user-login": "owner@github" };

/** A fake orchestrator: records its input, then plays a script. */
function scripted(chunks: HarnessChunk[], opts: { gate?: Promise<void> } = {}) {
  const calls: TurnInput[] = [];
  async function* run(input: TurnInput): AsyncGenerator<HarnessChunk> {
    calls.push(input);
    for (const c of chunks) {
      if (opts.gate && c.type === "done") {
        await Promise.race([
          opts.gate,
          new Promise<void>((r) => input.signal?.addEventListener("abort", () => r())),
        ]);
        if (input.signal?.aborted) {
          yield { type: "error", error: "aborted", recoverable: false, killCause: "aborted" };
          return;
        }
      }
      yield c;
    }
  }
  return { run, calls };
}

function handlerWith(run: (i: TurnInput) => AsyncIterable<HarnessChunk>, extra: Record<string, unknown> = {}) {
  return createWebHandler({
    config: config(),
    persona: "tester",
    agentDir: join(workdir, "personas", "tester"),
    harnesses: [],
    memory,
    settings,
    runTurnImpl: run,
    inboxRoot: (c) => join(workdir, "inbox", c.replace(/[^a-z0-9]/gi, "_")),
    ...extra,
  });
}

function req(path: string, init: RequestInit & { headers?: Record<string, string> } = {}) {
  return new Request(`http://127.0.0.1:7790${path}`, {
    ...init,
    headers: { ...OWNER, ...(init.headers ?? {}) },
  });
}

/** Read SSE events from a response until `stop` returns true. */
async function readEvents(res: Response, stop: (name: string) => boolean, timeoutMs = 3000) {
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const events: { name: string; data: any }[] = [];
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i: number;
    while ((i = buf.indexOf("\n\n")) >= 0) {
      const block = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const name = /^event: (.+)$/m.exec(block)?.[1];
      const data = /^data: (.+)$/m.exec(block)?.[1];
      if (!name) continue;
      events.push({ name, data: data ? JSON.parse(data) : undefined });
      if (stop(name)) {
        await reader.cancel();
        return events;
      }
    }
  }
  await reader.cancel();
  return events;
}

describe("web auth", () => {
  test("loopback detection", () => {
    expect(isLoopbackAddress("127.0.0.1")).toBe(true);
    expect(isLoopbackAddress("::1")).toBe(true);
    expect(isLoopbackAddress("::ffff:127.0.0.1")).toBe(true);
    expect(isLoopbackAddress("100.64.1.2")).toBe(false);
    expect(isLoopbackAddress(undefined)).toBe(false);
  });

  test("allowed login over loopback is accepted, case-insensitively", () => {
    const r = authorizeWebRequest({
      remoteAddress: LOOP,
      headers: new Headers({ "Tailscale-User-Login": "OWNER@github" }),
      allowedLogins: ["owner@github"],
    });
    expect(r).toEqual({ ok: true, login: "owner@github" });
  });

  test("non-loopback peer is refused even with a valid header", () => {
    const r = authorizeWebRequest({
      remoteAddress: "100.64.1.2",
      headers: new Headers(OWNER),
      allowedLogins: ["owner@github"],
    });
    expect(r.ok).toBe(false);
  });

  test("missing header is 401, unknown login is 403", () => {
    expect(
      authorizeWebRequest({ remoteAddress: LOOP, headers: new Headers(), allowedLogins: ["owner@github"] }),
    ).toMatchObject({ ok: false, status: 401 });
    expect(
      authorizeWebRequest({
        remoteAddress: LOOP,
        headers: new Headers({ "tailscale-user-login": "stranger@github" }),
        allowedLogins: ["owner@github"],
      }),
    ).toMatchObject({ ok: false, status: 403 });
  });

  test("dev login only fills a missing header, never overrides one", () => {
    expect(
      authorizeWebRequest({ remoteAddress: LOOP, headers: new Headers(), allowedLogins: ["owner@github"], devLogin: "owner@github" }),
    ).toMatchObject({ ok: true });
    expect(
      authorizeWebRequest({
        remoteAddress: LOOP,
        headers: new Headers({ "tailscale-user-login": "stranger@github" }),
        allowedLogins: ["owner@github"],
        devLogin: "owner@github",
      }),
    ).toMatchObject({ ok: false, status: 403 });
  });
});

describe("[channels.web] config", () => {
  test("defaults to loopback 7790", () => {
    expect(buildWebChannelConfig({ allowed_logins: ["me@github"] })).toEqual({
      host: "127.0.0.1",
      port: 7790,
      allowedLogins: ["me@github"],
    });
  });
  test("absent or no logins → disabled", () => {
    expect(buildWebChannelConfig(undefined)).toBeUndefined();
    expect(buildWebChannelConfig({ allowed_logins: [] })).toBeUndefined();
  });
  test("parses listen and app_dir; IPv6 loopback ok", () => {
    expect(buildWebChannelConfig({ allowed_logins: ["a"], listen: "[::1]:9000", app_dir: "D:/app" })).toEqual({
      host: "::1",
      port: 9000,
      allowedLogins: ["a"],
      appDir: "D:/app",
    });
  });
  test("non-loopback listen is an error", () => {
    expect(() => buildWebChannelConfig({ allowed_logins: ["a"], listen: "0.0.0.0:7790" })).toThrow(/loopback/);
    expect(() => buildWebChannelConfig({ allowed_logins: ["a"], listen: "100.64.0.1:7790" })).toThrow(/loopback/);
  });
});

describe("web session helpers", () => {
  test("conversation key is per login", () => {
    expect(webConversationKey("Owner@GitHub")).toBe("web:owner@github");
  });
  test("images become [attached: path] lines after the caption", () => {
    expect(harnessTextFor("look", ["/a/1.jpg", "/a/2.png"])).toBe("look\n\n[attached: /a/1.jpg]\n[attached: /a/2.png]");
    expect(harnessTextFor("  ", ["/a/1.jpg"])).toBe("[attached: /a/1.jpg]");
    expect(harnessTextFor("hi", [])).toBe("hi");
  });

  test("speech notes tell the model the text was dictated and the reply is read aloud", () => {
    expect(harnessTextFor("hoi", [], { dictated: true })).toBe(`hoi\n\n${DICTATED_NOTE}`);
    expect(harnessTextFor("hi", ["/a/1.jpg"], { spoken: true })).toBe(`hi\n\n[attached: /a/1.jpg]\n${SPOKEN_NOTE}`);
    expect(harnessTextFor("hi", [], { dictated: false, spoken: false })).toBe("hi");
    // The app's voice speaks English only; only a reply that is read aloud is bound to it.
    expect(harnessTextFor("hoi", [], { spoken: true })).toContain("Reply in English");
    expect(harnessTextFor("hoi", [], { dictated: true })).not.toContain("English");
  });
});

describe("web handler", () => {
  test("refuses a disallowed login and a non-loopback peer", async () => {
    const h = handlerWith(scripted([]).run);
    const r1 = await h(new Request("http://x/api/info", { headers: { "tailscale-user-login": "x@y" } }), LOOP);
    expect(r1.status).toBe(403);
    const r2 = await h(req("/api/info"), "100.64.0.9");
    expect(r2.status).toBe(403);
  });

  test("refuses writes sent by another page, and starts no turn", async () => {
    const { run, calls } = scripted([{ type: "done", finalText: "hi", harnessId: "pi" } as unknown as HarnessChunk]);
    const handle = handlerWith(run);
    const send = (headers: Record<string, string>, path = "/api/message") => {
      const body = new FormData();
      body.set("text", "hello");
      return handle(req(path, { method: "POST", body, headers }), LOOP);
    };
    const foreign: Record<string, string>[] = [
      { origin: "https://evil.example" },
      { origin: "http://127.0.0.1:9445" }, // same machine, other port
      { origin: "null" },
      { origin: "http://127.0.0.1:7790", "sec-fetch-site": "same-site" },
      { "sec-fetch-site": "cross-site" },
    ];
    for (const headers of foreign) {
      for (const path of ["/api/message", "/api/steer", "/api/stop", "/api/presence", "/api/push/subscribe"]) {
        expect((await send(headers, path)).status).toBe(403);
      }
    }
    expect(calls.length).toBe(0);
    // The app itself: same host, whatever the scheme in front of Serve.
    expect((await send({ origin: "https://127.0.0.1:7790", "sec-fetch-site": "same-origin" })).status).toBe(202);
    // Reads stay open to links from elsewhere.
    expect((await handle(req("/", { headers: { "sec-fetch-site": "cross-site" } }), LOOP)).status).toBe(200);
  });

  test("serves the embedded app", async () => {
    const h = handlerWith(scripted([]).run);
    const r = await h(req("/"), LOOP);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("text/html");
    expect(await r.text()).toContain("app.js");
    for (const name of ["app.js", "speech.js", "app.css", "vendor.js", "sw.js", "manifest.webmanifest", "icon.svg", "hljs.css"]) {
      expect(typeof EMBEDDED_APP[name]).toBe("string");
      expect(EMBEDDED_APP[name]!.length).toBeGreaterThan(0);
    }
    expect((await h(req("/nope.js"), LOOP)).status).toBe(404);
  });

  test("info reports persona and voice availability", async () => {
    const h = handlerWith(scripted([]).run);
    const r = await h(req("/api/info"), LOOP);
    expect(await r.json()).toMatchObject({ persona: "tester", login: "owner@github", voice: false });
  });

  test("a web turn carries the configured prompt-cache settings, like every other chat channel", async () => {
    const s = scripted([{ type: "done", finalText: "ok" }]);
    const promptCache = { enabled: true, maxEpochBytes: 130_000 };
    const h = handlerWith(s.run, { config: { ...config(), promptCache } as Config });
    const sse = await h(req("/api/events"), LOOP);
    const reading = readEvents(sse, (n) => n === "done");
    const fd = new FormData();
    fd.set("text", "hello");
    expect((await h(req("/api/message", { method: "POST", body: fd }), LOOP)).status).toBe(202);
    await reading;
    expect(s.calls[0]!.promptCache).toEqual(promptCache);
  });

  test("a message streams one answer with thinking and tools, trusted, reasoning requested", async () => {
    const s = scripted([
      { type: "reasoning", text: "let me think" },
      { type: "text", text: "Checking. " },
      { type: "progress", note: "bash", tool: { title: "bash: ls", kind: "execute", locations: [] } },
      { type: "text", text: "**Done**" },
      { type: "done", finalText: "Checking. **Done**" },
    ]);
    const h = handlerWith(s.run);
    const sse = await h(req("/api/events"), LOOP);
    const reading = readEvents(sse, (n) => n === "done");
    const fd = new FormData();
    fd.set("text", "hello");
    const post = await h(req("/api/message", { method: "POST", body: fd }), LOOP);
    expect(post.status).toBe(202);
    const events = await reading;
    const names = events.map((e) => e.name).filter((name) => name !== "status");
    expect(names[0]).toBe("snapshot");
    expect(names).toEqual(["snapshot", "turn.start", "thinking", "text", "tool", "text", "tool.done", "done"]);
    expect(events.find((e) => e.name === "thinking")!.data.text).toBe("let me think");
    expect(events.find((e) => e.name === "tool")!.data.title).toBe("bash: ls");
    expect(events.at(-1)!.data.text).toBe("Checking. **Done**");
    expect(s.calls[0]).toMatchObject({
      persona: "tester",
      conversation: "web:owner@github",
      userMessage: "hello",
      trusted: true,
      replyAudience: "private",
      streamReasoning: true,
      streamModelStatus: true,
    });
  });

  test("a notification saved by another process reaches the open app; a turn's own rows do not", async () => {
    const h = handlerWith(async function* (input: TurnInput) {
      const row = { persona: "tester", conversation: input.conversation };
      await memory.appendTurnPair({ ...row, role: "user", text: input.userMessage }, { ...row, role: "assistant", text: "Reply" });
      yield { type: "done", finalText: "Reply" };
    });
    const reading = readEvents(await h(req("/api/events"), LOOP), (name) => name === "history", 8000);
    const form = new FormData();
    form.set("text", "Hello");
    expect((await h(req("/api/message", { method: "POST", body: form }), LOOP)).status).toBe(202);
    await new Promise((r) => setTimeout(r, 2300)); // one check sees only the turn's own rows
    await memory.appendTurn({ persona: "tester", conversation: "web:owner@github", role: "assistant", text: "[notification] Walk" });
    const names = (await reading).map((e) => e.name);
    expect(names.filter((name) => name === "history").length).toBe(1);
    expect(names.indexOf("history")).toBeGreaterThan(names.indexOf("done"));
    const { messages } = await (await h(req("/api/history"), LOOP)).json() as any;
    expect(messages.at(-1).text).toBe("[notification] Walk");
  }, 12_000);

  test("context use reaches the stream, outlives the turn and shrinks on /reset", async () => {
    const context = { system: 9000, history: 4000, turn: 700, window: 262144 };
    const h = handlerWith(async function* () {
      yield { type: "model-status", status: { phase: "waiting" } };
      yield { type: "model-status", status: { phase: "context", context: { ...context, read: 9100 } } };
      yield { type: "model-status", status: { phase: "context", context } };
      yield { type: "done", finalText: "Reply" };
    });
    const stream = readEvents(await h(req("/api/events"), LOOP), (name) => name === "done");
    const send = async (text: string) => {
      const form = new FormData();
      form.set("text", text);
      return await h(req("/api/message", { method: "POST", body: form }), LOOP);
    };
    expect((await send("Hello")).status).toBe(202);
    const events = await stream;
    expect(events[0]!.data.context).toBeNull();
    expect(events.filter((e) => e.name === "context").map((e) => e.data.context)).toEqual([{ ...context, read: 9100 }, context]);
    expect(events.filter((e) => e.name === "status").map((e) => e.data.note)).toEqual(["Waiting for llama.cpp…"]);
    const after = await readEvents(await h(req("/api/events"), LOOP), (name) => name === "snapshot");
    expect(after[0]!.data).toMatchObject({ turn: null, context });
    await send("/reset");
    const cleared = await readEvents(await h(req("/api/events"), LOOP), (name) => name === "snapshot");
    expect(cleared[0]!.data.context).toEqual({ ...context, history: 0, turn: 0 });
  });

  test("model status reaches the stream and survives reconnect during prefill", async () => {
    const resume = Promise.withResolvers<void>();
    const h = handlerWith(async function* () {
      yield { type: "model-status", status: { phase: "prefill", total: 8000, processed: 3200, cached: 2000, tokensPerSecond: 1000 } };
      await resume.promise;
      yield { type: "model-status", status: { phase: "thinking", tokensPerSecond: 42 } };
      yield { type: "reasoning", text: "Some analysis" };
      yield { type: "progress", note: "read fixture" };
      yield { type: "model-status", status: { phase: "waiting" } };
      yield { type: "model-status", status: { phase: "writing", tokensPerSecond: 45 } };
      yield { type: "text", text: "Reply" };
      yield { type: "done", finalText: "Reply" };
    });
    const first = readEvents(await h(req("/api/events"), LOOP), (name) => name === "status");
    const form = new FormData();
    form.set("text", "Hello");
    expect((await h(req("/api/message", { method: "POST", body: form }), LOOP)).status).toBe(202);
    const note = "Prefilling 3.2k/8k (2k cached) · 1,000 tok/s";
    try {
      expect((await first).at(-1)?.data.note).toBe(note);
      const reconnect = await h(req("/api/events"), LOOP);
      resume.resolve();
      const events = await readEvents(reconnect, (name) => name === "done");
      expect(events[0]?.data.turn.status).toBe(note);
      expect(events.filter((event) => event.name === "status").map((event) => event.data.note)).toEqual([
        "Thinking · 42 tok/s", "read fixture", "Waiting for llama.cpp…", "Writing · 45 tok/s",
      ]);
    } finally {
      resume.resolve();
    }
  });

  test("history returns a completed trace only for its authenticated session", async () => {
    const h = handlerWith(async function* (input) {
      yield { type: "reasoning", text: "Live trace" };
      yield { type: "progress", note: "read", tool: { title: "read: fixture", kind: "read", locations: [] } };
      const { persona, conversation, userMessage } = input;
      await memory.appendTurnPair(
        { persona, conversation, role: "user", text: userMessage },
        { persona, conversation, role: "assistant", text: "Reply" },
      );
      yield { type: "done", finalText: "Reply" };
    }, { settings: { ...settings, allowedLogins: ["Owner@github", "Other@github"] } });
    const stream = await h(req("/api/events"), LOOP);
    const reading = readEvents(stream, (name) => name === "done");
    const form = new FormData();
    form.set("text", "Hello");
    expect((await h(req("/api/message", { method: "POST", body: form }), LOOP)).status).toBe(202);
    await reading;

    const response = await h(req("/api/history"), LOOP);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const { messages } = await response.json() as { messages: WebHistoryMessage[] };
    expect(messages).toMatchObject([
      { role: "user", text: "Hello" },
      { role: "assistant", text: "Reply", trace: {
        thinking: "Live trace", tools: [{ title: "read: fixture" }], truncated: false,
      } },
    ]);
    expect(messages[0]?.trace).toBeUndefined();
    expect(await (await h(req("/api/history", { headers: {
      "tailscale-user-login": "other@github",
    } }), LOOP)).json()).toEqual({ messages: [] });

    // A fresh handler sees the same stored replies without the live details.
    const fresh = handlerWith(scripted([]).run);
    const historyAfterRestart = await (await fresh(req("/api/history"), LOOP)).json() as
      { messages: WebHistoryMessage[] };
    expect(historyAfterRestart.messages[1]).toEqual({
      role: "assistant", text: "Reply", at: messages[1]!.at,
    });
  });

  test("the completed trace cache bounds payloads, turn count, and age", async () => {
    let future: number | undefined;
    const session = createWebSession({
      config: config(), persona: "tester", agentDir: workdir, login: "owner@github",
      harnesses: [], memory, inboxDir: workdir, now: () => future ?? Date.now(),
      async *runTurnImpl({ persona, conversation, userMessage }) {
        yield { type: "reasoning", text: "x".repeat(65_000) };
        await memory.appendTurnPair(
          { persona, conversation, role: "user", text: userMessage },
          { persona, conversation, role: "assistant", text: "Same reply" },
        );
        yield { type: "done", finalText: "Same reply" };
      },
    });
    for (let i = 0; i < 9; i++) {
      const text = `Question ${i}`;
      expect(session.startTurn({ text, images: [] }, text)).toBeDefined();
      await session.idle();
    }
    const replies = (await session.history(20)).filter(({ role }) => role === "assistant");
    expect(replies[0]?.trace).toBeUndefined();
    expect(replies.filter(({ trace }) => trace)).toHaveLength(8);
    expect(replies.at(-1)?.trace?.thinking).toHaveLength(64_000);
    expect(replies.at(-1)?.trace?.truncated).toBe(true);
    future = Date.now() + 31 * 60_000;
    expect((await session.history(20)).every(({ trace }) => !trace)).toBe(true);
  });

  test("Pi's placeholder tool rows are replaced by their execution rows", async () => {
    const s = scripted([
      { type: "progress", note: "tool: read", tool: { title: "tool: read", kind: "other", locations: [] } },
      { type: "progress", note: "tool: bash", tool: { title: "tool: bash", kind: "other", locations: [] } },
      { type: "progress", note: "read: /a.png", tool: { title: "read: /a.png", kind: "read", locations: [] } },
      { type: "progress", note: "bash: echo hi", tool: { title: "bash: echo hi", kind: "execute", locations: [] } },
      { type: "done", finalText: "ok" },
    ]);
    const h = handlerWith(s.run);
    const sse = await h(req("/api/events"), LOOP);
    const reading = readEvents(sse, (n) => n === "done");
    const fd = new FormData();
    fd.set("text", "go");
    await h(req("/api/message", { method: "POST", body: fd }), LOOP);
    const events = await reading;
    const tools = events.filter((e) => e.name === "tool").map((e) => [e.data.index, e.data.title]);
    expect(tools).toEqual([
      [0, "tool: read"],
      [1, "tool: bash"],
      [0, "read: /a.png"],
      [1, "bash: echo hi"],
    ]);
    const done = events.filter((e) => e.name === "tool.done").map((e) => e.data.index);
    expect(done).toEqual([0, 1]);
  });

  test("a dictated message sent with read-aloud on carries both speech notes", async () => {
    const s = scripted([{ type: "done", finalText: "ok" }]);
    const h = handlerWith(s.run);
    const fd = new FormData();
    fd.set("text", "hoe laat is het");
    fd.set("dictated", "1");
    fd.set("spoken", "1");
    const post = await h(req("/api/message", { method: "POST", body: fd }), LOOP);
    expect(post.status).toBe(202);
    await new Promise((r) => setTimeout(r, 50));
    expect(s.calls[0]?.userMessage).toBe(`hoe laat is het\n\n${DICTATED_NOTE}\n${SPOKEN_NOTE}`);
  });

  test("images are saved, referenced in history, and passed to the turn in upload order", async () => {
    const s = scripted([{ type: "done", finalText: "nice cat" }]);
    const h = handlerWith(s.run);
    const fd = new FormData();
    fd.set("text", "what is this?");
    fd.append("image", new Blob([new Uint8Array([0xff, 0xd8, 0xff, 1, 2, 3])], { type: "image/jpeg" }), "cat.jpg");
    fd.append("image", new Blob([new Uint8Array([0xff, 0xd8, 0xff, 4, 5, 6])], { type: "image/jpeg" }), "dog.jpg");
    const post = await h(req("/api/message", { method: "POST", body: fd }), LOOP);
    expect(post.status).toBe(202);
    await new Promise((r) => setTimeout(r, 50));
    const [call] = s.calls;
    expect(call?.imagePaths).toHaveLength(2);
    const paths = call!.imagePaths!;
    expect(call?.userMessage).toBe(harnessTextFor("what is this?", [...paths]));
    for (const [i, path] of paths.entries()) {
      expect(path).toMatch(/[\\/][0-9a-f]{16}\.jpg$/);
      expect(existsSync(path)).toBe(true);
      const name = path.split(/[\\/]/).pop()!;
      const file = await h(req(`/api/file/${name}`), LOOP);
      expect(file.status).toBe(200);
      expect(file.headers.get("content-type")).toBe("image/jpeg");
      expect(new Uint8Array(await file.arrayBuffer())[3]).toBe(i === 0 ? 1 : 4);
    }
  });

  test("unsupported upload type is rejected and nothing is written", async () => {
    const h = handlerWith(scripted([]).run);
    const fd = new FormData();
    fd.append("image", new Blob(["x"], { type: "application/pdf" }), "a.pdf");
    const r = await h(req("/api/message", { method: "POST", body: fd }), LOOP);
    expect(r.status).toBe(415);
    expect(existsSync(join(workdir, "inbox"))).toBe(false);
  });

  test("file endpoint refuses anything but an inbox hash name", async () => {
    const h = handlerWith(scripted([]).run);
    for (const p of ["/api/file/..%2F..%2Fsecret.jpg", "/api/file/vault.sqlite", "/api/file/abc.jpg"]) {
      expect((await h(req(p), LOOP)).status).toBe(404);
    }
  });

  test("a second message while busy is 409; /stop aborts the turn", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const s = scripted([{ type: "text", text: "working" }, { type: "done", finalText: "working" }], { gate });
    const h = handlerWith(s.run);
    const fd = () => {
      const f = new FormData();
      f.set("text", "go");
      return f;
    };
    expect((await h(req("/api/message", { method: "POST", body: fd() }), LOOP)).status).toBe(202);
    expect((await h(req("/api/message", { method: "POST", body: fd() }), LOOP)).status).toBe(409);
    const stop = await h(req("/api/stop", { method: "POST" }), LOOP);
    expect(await stop.json()).toEqual({ stopped: true });
    await new Promise((r) => setTimeout(r, 50));
    // Interrupted turn was persisted with the user's message kept.
    const turns = await memory.recentTurnsForConversationDisplay("tester", "web:owner@github", 10);
    expect(turns[0]?.text).toBe("go");
    release();
    // Free again.
    expect((await h(req("/api/message", { method: "POST", body: fd() }), LOOP)).status).toBe(202);
  });

  test("an unknown slash command is answered in-app, not sent to the model", async () => {
    const s = scripted([]);
    const h = handlerWith(s.run);
    const fd = new FormData();
    fd.set("text", "/definitely-not-a-command");
    const r = await h(req("/api/message", { method: "POST", body: fd }), LOOP);
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ command: true });
    expect(s.calls.length).toBe(0);
  });

  test("a path-like message still reaches the model", async () => {
    const s = scripted([{ type: "done", finalText: "ok" }]);
    const h = handlerWith(s.run);
    const fd = new FormData();
    fd.set("text", "/usr/bin/env what is this");
    const r = await h(req("/api/message", { method: "POST", body: fd }), LOOP);
    expect(r.status).toBe(202);
  });

  test("voice without STT is a 503 with the standard message", async () => {
    const h = handlerWith(scripted([]).run);
    const fd = new FormData();
    fd.set("audio", new Blob([new Uint8Array(2000)], { type: "audio/webm" }), "v.webm");
    const r = await h(req("/api/voice", { method: "POST", body: fd }), LOOP);
    expect(r.status).toBe(503);
    expect(((await r.json()) as { error: string }).error).toMatch(/voice transcription is disabled/);
  });

  test("speech returns one sentence as audio from the configured voice", async () => {
    const said: string[] = [];
    const h = handlerWith(scripted([]).run, {
      synthesizeImpl: async (_c: Config, text: string) => {
        said.push(text);
        return { ok: true, audio: { data: Buffer.from([1, 2, 3]), mime: "audio/mpeg" } };
      },
    });
    const post = (body: unknown) =>
      h(req("/api/speech", { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } }), LOOP);
    const r = await post({ text: "  Hello there.  " });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("audio/mpeg");
    expect([...new Uint8Array(await r.arrayBuffer())]).toEqual([1, 2, 3]);
    expect(said).toEqual(["Hello there."]);
    expect((await post({ text: "" })).status).toBe(400);
    expect((await post({ text: "x".repeat(1001) })).status).toBe(413);
  });

  test("speech reports a synthesis failure without the provider's details", async () => {
    const h = handlerWith(scripted([]).run, {
      synthesizeImpl: async () => ({ ok: false, error: "secret upstream detail" }),
    });
    const r = await h(req("/api/speech", { method: "POST", body: JSON.stringify({ text: "Hi." }) }), LOOP);
    expect(r.status).toBe(502);
    expect(await r.text()).not.toContain("secret");
  });

  test("clientlog accepts a short report", async () => {
    const h = handlerWith(scripted([]).run);
    const r = await h(req("/api/clientlog", { method: "POST", body: JSON.stringify({ event: "speech playback failed", detail: "play() NotAllowedError" }) }), LOOP);
    expect(r.status).toBe(200);
  });

  test("info says whether the server can speak", async () => {
    const h = handlerWith(scripted([]).run, { ttsSupportImpl: async () => ({ ok: true }) });
    const r = await h(req("/api/info"), LOOP);
    expect(((await r.json()) as { speech: boolean }).speech).toBe(true);
  });

  test("voice transcript starts a turn", async () => {
    const s = scripted([{ type: "done", finalText: "heard you" }]);
    const h = handlerWith(s.run, {
      sttSupportImpl: async () => ({ ok: true }),
      transcribeImpl: async (_c: Config, audio: Buffer, mime: string) => {
        expect(mime).toBe("audio/webm");
        expect(audio.byteLength).toBe(2000);
        return { ok: true, text: " remind me at five " };
      },
    });
    const fd = new FormData();
    fd.set("audio", new Blob([new Uint8Array(2000)], { type: "audio/webm;codecs=opus" }), "v.webm");
    const r = await h(req("/api/voice", { method: "POST", body: fd }), LOOP);
    expect(r.status).toBe(202);
    expect(((await r.json()) as { transcript: string }).transcript).toBe("remind me at five");
    await new Promise((r) => setTimeout(r, 20));
    expect(s.calls[0]!.userMessage).toBe(`remind me at five\n\n${DICTATED_NOTE}`);
  });

  test("transcribe-only voice returns the text and starts no turn, even while busy", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const s = scripted([{ type: "done", finalText: "ok" }], { gate });
    const h = handlerWith(s.run, {
      sttSupportImpl: async () => ({ ok: true }),
      transcribeImpl: async () => ({ ok: true, text: " herinner me om vijf uur " }),
    });
    const busy = new FormData();
    busy.set("text", "long job");
    expect((await h(req("/api/message", { method: "POST", body: busy }), LOOP)).status).toBe(202);
    const fd = new FormData();
    fd.set("mode", "transcribe");
    fd.set("audio", new Blob([new Uint8Array(2000)], { type: "audio/mp4" }), "voice.m4a");
    const r = await h(req("/api/voice", { method: "POST", body: fd }), LOOP);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ transcript: "herinner me om vijf uur" });
    release();
    await new Promise((r) => setTimeout(r, 20));
    expect(s.calls.map((c) => c.userMessage)).toEqual(["long job"]);
  });

  test("a reconnecting client gets the in-flight turn as a snapshot", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const s = scripted(
      [{ type: "reasoning", text: "hmm" }, { type: "text", text: "half" }, { type: "done", finalText: "half done" }],
      { gate },
    );
    const h = handlerWith(s.run);
    const fd = new FormData();
    fd.set("text", "go");
    await h(req("/api/message", { method: "POST", body: fd }), LOOP);
    await new Promise((r) => setTimeout(r, 20));
    const events = await readEvents(await h(req("/api/events"), LOOP), (n) => n === "snapshot");
    expect(events[0]!.data.turn).toMatchObject({ text: "half", thinking: "hmm", user: { text: "go" } });
    release();
  });
});

describe("runWebServer", () => {
  test("listens on loopback and stops on abort", async () => {
    const ac = new AbortController();
    let port = 0;
    const done = runWebServer({
      config: config(),
      persona: "tester",
      agentDir: workdir,
      harnesses: [],
      memory,
      settings,
      signal: ac.signal,
      port: 0,
      out: { write() {} },
      onListening: (p) => (port = p),
      runTurnImpl: scripted([]).run,
    });
    while (!port) await new Promise((r) => setTimeout(r, 5));
    const r = await fetch(`http://127.0.0.1:${port}/api/info`, { headers: OWNER });
    expect(r.status).toBe(200);
    ac.abort();
    await done;
    expect((await readdir(workdir)).length).toBeGreaterThanOrEqual(0);
  });
});

describe("sttFileName", () => {
  test("matches the recording container", async () => {
    const { sttFileName } = await import("../src/lib/audio.ts");
    expect(sttFileName("audio/webm")).toBe("voice.webm");
    expect(sttFileName("audio/mp4")).toBe("voice.m4a");
    expect(sttFileName("audio/ogg")).toBe("voice.ogg");
    expect(sttFileName("")).toBe("voice.ogg");
  });
});

describe("GET /api/status", () => {
  const voiceConfig = () => ({
    ...config(),
    voice: {
      provider: "openai-compatible",
      sttTimeoutMs: 5_000,
      openaiCompatible: { baseUrl: "http://voice.test/v1/", keyEnv: "", sttModel: "stt", ttsModel: "tts", voice: "v", speed: 1 },
    },
  }) as unknown as Config;

  function statusHandler(routes: Record<string, () => Response>, route: "llamacpp" | "basalt" | "deferred" = "llamacpp") {
    const asked: string[] = [];
    const statusFetch = (async (url: string) => {
      asked.push(url);
      const r = routes[url];
      if (!r) throw new Error("connection refused");
      return r();
    }) as unknown as typeof fetch;
    const h = createWebHandler({
      config: voiceConfig(),
      persona: "tester",
      agentDir: join(workdir, "personas", "tester"),
      harnesses: [],
      memory,
      settings: { ...settings, modelStatusUrl: "http://model.test/health" },
      runTurnImpl: scripted([]).run,
      statusFetch,
      launcherRoute: async () => route,
    });
    return { h, asked };
  }

  test("all up: model health and the voice model list", async () => {
    const { h, asked } = statusHandler({
      "http://model.test/health": () => Response.json({ status: "ok" }),
      "http://voice.test/v1/models": () => Response.json({ data: [{ id: "stt" }, { id: "tts" }] }),
    });
    const r = await h(req("/api/status"), LOOP);
    expect(await r.json()).toEqual({
      checks: [
        { name: "model", ok: true },
        { name: "voice input", ok: true },
        { name: "voice output", ok: true },
      ],
    });
    expect(asked.sort()).toEqual(["http://model.test/health", "http://voice.test/v1/models"]);
  });

  test("model unreachable, and voice output missing from the list", async () => {
    const { h } = statusHandler({
      "http://voice.test/v1/models": () => Response.json({ data: [{ id: "stt" }] }),
    });
    const r = await h(req("/api/status"), LOOP);
    expect(((await r.json()) as { checks: unknown[] }).checks).toEqual([
      { name: "model", ok: false },
      { name: "voice input", ok: true },
      { name: "voice output", ok: false },
    ]);
  });

  test("the model's check names the model the chat uses", async () => {
    const named = async (model: string, route: "llamacpp" | "basalt" = "llamacpp") => {
      const h = createWebHandler({
        config: voiceConfig(), persona: "tester", agentDir: join(workdir, "personas", "tester"), memory,
        harnesses: [{ id: "native", modelInfo: () => ({ model }) } as unknown as Parameters<typeof createWebHandler>[0]["harnesses"][number]],
        settings: { ...settings, modelStatusUrl: "http://model.test/health" }, runTurnImpl: scripted([]).run,
        statusFetch: (async () => Response.json({ data: [] })) as unknown as typeof fetch, launcherRoute: async () => route,
      });
      return ((await (await h(req("/api/status"), LOOP)).json()) as { checks: { model?: string }[] }).checks[0]!.model;
    };
    expect(await named("llamacpp/gemma4-31b-qat:xhigh")).toBe("gemma4-31b-qat");
    expect(await named("glimmer-1.5")).toBe("glimmer-1.5");
    expect(await named("(pi default)")).toBeUndefined();
    expect(await named("glimmer-1.5", "basalt")).toBeUndefined(); // Basalt serves its own
  });

  test("Launcher's Basalt ownership stands in for the llama.cpp model URL", async () => {
    const voice = { "http://voice.test/v1/models": () => Response.json({ data: [{ id: "stt" }, { id: "tts" }] }) };
    for (const [route, ok] of [["basalt", true], ["deferred", false]] as const) {
      const { h, asked } = statusHandler(voice, route);
      const r = await h(req("/api/status"), LOOP);
      expect(((await r.json()) as { checks: { name: string; ok: boolean }[] }).checks[0]).toEqual({ name: "model", ok });
      expect(asked).not.toContain("http://model.test/health");
    }
  });

  test("no model URL and no voice: nothing to check", async () => {
    const h = handlerWith(scripted([]).run, { statusFetch: () => { throw new Error("not called"); } });
    const r = await h(req("/api/status"), LOOP);
    expect(await r.json()).toEqual({ checks: [] });
  });

  test("model_status_url is parsed and must be http(s)", () => {
    expect(buildWebChannelConfig({ allowed_logins: ["o@github"], model_status_url: "http://127.0.0.1:8080/health" })?.modelStatusUrl)
      .toBe("http://127.0.0.1:8080/health");
    expect(() => buildWebChannelConfig({ allowed_logins: ["o@github"], model_status_url: "127.0.0.1:8080" })).toThrow();
  });
});
