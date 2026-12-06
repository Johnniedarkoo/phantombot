import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildWebChannelConfig, type Config, type WebChannelSettings } from "../src/config.ts";
import { authorizeWebRequest, isLoopbackAddress } from "../src/channels/web/auth.ts";
import { createWebHandler, runWebServer } from "../src/channels/web/server.ts";
import { harnessTextFor, webConversationKey } from "../src/channels/web/session.ts";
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
async function readEvents(res: Response, stop: (name: string) => boolean) {
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const events: { name: string; data: any }[] = [];
  const deadline = Date.now() + 3000;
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
});

describe("web handler", () => {
  test("refuses a disallowed login and a non-loopback peer", async () => {
    const h = handlerWith(scripted([]).run);
    const r1 = await h(new Request("http://x/api/info", { headers: { "tailscale-user-login": "x@y" } }), LOOP);
    expect(r1.status).toBe(403);
    const r2 = await h(req("/api/info"), "100.64.0.9");
    expect(r2.status).toBe(403);
  });

  test("serves the embedded app", async () => {
    const h = handlerWith(scripted([]).run);
    const r = await h(req("/"), LOOP);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("text/html");
    expect(await r.text()).toContain("app.js");
    for (const name of ["app.js", "app.css", "vendor.js", "sw.js", "manifest.webmanifest", "icon.svg", "hljs.css"]) {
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
    const names = events.map((e) => e.name);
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
    });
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

  test("images are saved to the inbox and referenced by absolute path", async () => {
    const s = scripted([{ type: "done", finalText: "nice cat" }]);
    const h = handlerWith(s.run);
    const fd = new FormData();
    fd.set("text", "what is this?");
    fd.append("image", new Blob([new Uint8Array([0xff, 0xd8, 0xff, 1, 2, 3])], { type: "image/jpeg" }), "cat.jpg");
    const post = await h(req("/api/message", { method: "POST", body: fd }), LOOP);
    expect(post.status).toBe(202);
    await new Promise((r) => setTimeout(r, 50));
    const msg = s.calls[0]!.userMessage;
    expect(msg).toMatch(/^what is this\?\n\n\[attached: .+[\\/][0-9a-f]{16}\.jpg\]$/);
    const path = /\[attached: (.+)\]/.exec(msg)![1]!;
    expect(existsSync(path)).toBe(true);
    const name = path.split(/[\\/]/).pop()!;
    const file = await h(req(`/api/file/${name}`), LOOP);
    expect(file.status).toBe(200);
    expect(file.headers.get("content-type")).toBe("image/jpeg");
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
    expect(s.calls[0]!.userMessage).toBe("remind me at five");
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
