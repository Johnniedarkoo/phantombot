import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildWebChannelConfig, type Config } from "../src/config.ts";
import { chatModelId, chatSlot, loadPrimaryModel, ReadAhead, type ReadableSession } from "../src/channels/web/readAhead.ts";
import { createWebHandler } from "../src/channels/web/server.ts";
import { createWebSession } from "../src/channels/web/session.ts";
import { renderConversationPayload } from "../src/harnesses/payload.ts";
import type { ContextUse, Harness, HarnessChunk, HarnessRequest } from "../src/harnesses/types.ts";
import { openMemoryStore, type MemoryStore } from "../src/memory/store.ts";
import { clearPromptCacheEpochs } from "../src/orchestrator/promptCache.ts";
import { runTurn } from "../src/orchestrator/turn.ts";

/** A model that thinks until it is aborted when asked to read ahead. */
class FakeModel implements Harness {
  readonly id = "fake";
  readonly requests: HarnessRequest[] = [];
  thinks = true;
  context: ContextUse[] = [];
  async available() { return true; }
  async *invoke(req: HarnessRequest): AsyncGenerator<HarnessChunk> {
    this.requests.push(req);
    if (req.userMessage !== ".") return yield { type: "done", finalText: `answer to ${req.userMessage}` };
    for (const context of this.context) yield { type: "model-status", status: { phase: "context", context } };
    if (this.thinks) yield { type: "reasoning", text: "hm" } as HarnessChunk;
    if (!req.signal?.aborted) await new Promise<void>((r) => req.signal?.addEventListener("abort", () => r()));
    yield { type: "error", error: "aborted", recoverable: false, killCause: "aborted" };
  }
}

describe("a web session reading ahead", () => {
  let dir: string;
  let memory: MemoryStore;
  beforeEach(async () => {
    clearPromptCacheEpochs();
    dir = await mkdtemp(join(tmpdir(), "phantombot-readahead-"));
    await mkdir(join(dir, "tester"), { recursive: true });
    await writeFile(join(dir, "tester", "BOOT.md"), "# Tester");
    await writeFile(join(dir, "tester", "MEMORY.md"), "first memory");
    memory = await openMemoryStore(":memory:");
  });
  afterEach(async () => {
    clearPromptCacheEpochs();
    await memory.close();
    await rm(dir, { recursive: true, force: true });
  });

  function chat() {
    const model = new FakeModel();
    const events: string[] = [];
    const session = createWebSession({
      config: {
        harnessIdleTimeoutMs: 5_000,
        harnessHardTimeoutMs: 5_000,
        promptCache: { enabled: true, maxEpochBytes: 260_000 },
      } as Config,
      persona: "tester",
      agentDir: join(dir, "tester"),
      login: "owner@github",
      harnesses: [model],
      memory,
      inboxDir: join(dir, "inbox"),
      runTurnImpl: runTurn,
    });
    session.subscribe((e) => events.push(e.type));
    const say = async (text: string) => {
      session.startTurn({ text, images: [] }, text);
      await session.idle();
    };
    return { model, events, session, say };
  }

  test("sends the start of the next message, and leaves no trace", async () => {
    const { model, events, session, say } = chat();
    await say("one");
    await say("two");
    await writeFile(join(dir, "tester", "MEMORY.md"), "second memory");
    events.length = 0;
    await session.readAhead();
    expect(events).toEqual([]);
    expect(session.busy).toBe(false);
    expect(await session.history(10)).toHaveLength(4);
    await say("three");

    const [read, next] = model.requests.slice(-2) as [HarnessRequest, HarnessRequest];
    expect(read.systemPrompt).toContain("second memory");
    expect(next.systemPrompt).toBe(read.systemPrompt);
    expect(next.toolsMode).toBe(read.toolsMode);
    expect(read.turnContext ?? "").toBe("");
    const prompt = renderConversationPayload(read);
    expect(prompt).toContain("answer to two");
    expect(prompt.endsWith("\n\n.")).toBe(true);
    expect(renderConversationPayload(next).startsWith(prompt.slice(0, -1))).toBe(true);
    expect(await session.history(10)).toHaveLength(6);
  });

  test("a message sent meanwhile takes over", async () => {
    const { model, session, say } = chat();
    model.thinks = false;
    const reading = session.readAhead();
    while (model.requests.length === 0) await Bun.sleep(1);
    await say("hello");
    await reading;
    expect(model.requests.map((r) => r.userMessage)).toEqual([".", "hello"]);
    expect((await session.history(10)).map((m) => m.text)).toEqual(["hello", "answer to hello"]);
  });

  test("shows how full the context is, without a turn", async () => {
    const { model, events, session } = chat();
    model.context = [
      { system: 100, history: 50, turn: 2, read: 60, window: 1000 },
      { system: 100, history: 50, turn: 2, window: 1000 },
    ];
    expect(session.context()).toBeUndefined();
    await session.readAhead();
    expect(events).toEqual(["context", "context"]);
    expect(session.context()).toEqual({ system: 100, history: 50, turn: 0, window: 1000 });
  });

  test("tells the app while the model loads and first reads, not at later reads", async () => {
    const { model, session } = chat();
    const told: unknown[] = [];
    session.subscribe((e) => {
      if (e.type === "preparing") told.push(e.phase);
      if (e.type === "context") told.push(e.context && e.context.system);
    });
    model.context = [{ system: 100, history: 50, turn: 2, window: 1000 }];
    session.loading(true);
    session.loading(true);
    expect(session.preparing()).toBe("loading");
    session.loading(false);
    await session.readAhead(true);
    expect(told).toEqual(["loading", null, "reading", 100, null]);
    told.length = 0;
    await session.readAhead();
    session.loading(true); // the next model starts empty
    expect(told).toEqual([100, null, "loading"]);
    expect(session.context()).toBeUndefined();
    session.startTurn({ text: "hello", images: [] }, "hello");
    expect(session.preparing()).toBeUndefined();
    session.loading(true);
    expect(session.preparing()).toBeUndefined();
    await session.idle();
  });

  test("does nothing during a turn", async () => {
    const { model, session } = chat();
    session.startTurn({ text: "hello", images: [] }, "hello");
    await session.readAhead();
    await session.idle();
    expect(model.requests.map((r) => r.userMessage)).toEqual(["hello"]);
  });
});

describe("when to read ahead", () => {
  function setup() {
    const state = { slot: "empty:0" as string | undefined, persona: "a", reads: 0, told: [] as (boolean | undefined)[] };
    const session = {
      busy: false as boolean,
      idle: async () => { state.slot = `turn${state.reads}:9`; },
      readAhead: async (announce?: boolean) => { state.told.push(announce); state.reads++; state.slot = `read${state.reads}:9`; },
      loading: () => {},
    };
    const ahead = new ReadAhead({ slot: async () => state.slot, persona: async () => state.persona, settleMs: 1 }, session as ReadableSession);
    return { state, session, ahead };
  }

  test("at the start, and then only after a change that has settled", async () => {
    const { state, ahead } = setup();
    await ahead.tick();
    await ahead.tick();
    expect(state.reads).toBe(1);
    for (const change of [
      () => { state.persona = "b"; },
      () => { state.slot = "empty:0"; },
      () => { state.slot = "77:1200"; },
    ]) {
      const before = state.reads;
      change();
      await ahead.tick();
      expect(state.reads).toBe(before);
      await ahead.tick();
      await ahead.tick();
      expect(state.reads).toBe(before + 1);
    }
  });

  test("after the model has loaded, and only then the app is told", async () => {
    const { state, ahead } = setup();
    state.slot = "loading";
    await ahead.tick();
    expect([ahead.loading, state.reads]).toEqual([true, 0]);
    state.slot = "empty:0";
    await ahead.tick();
    expect([ahead.loading, state.reads]).toEqual([false, 1]);
    state.persona = "b";
    for (let i = 0; i < 3; i++) await ahead.tick();
    expect(state.told).toEqual([true, false]);
  });

  test("waits while files keep changing", async () => {
    const { state, ahead } = setup();
    await ahead.tick();
    for (const p of ["b", "c", "d"]) {
      state.persona = p;
      await ahead.tick();
    }
    expect(state.reads).toBe(1);
    await ahead.tick();
    expect(state.reads).toBe(2);
  });

  test("not after an ordinary turn, during one, or without the model", async () => {
    const { state, session, ahead } = setup();
    await ahead.turn(session);
    await ahead.tick();
    session.busy = true;
    state.slot = "other:1";
    await ahead.tick();
    session.busy = false;
    state.slot = undefined;
    await ahead.tick();
    await ahead.tick();
    expect(state.reads).toBe(0);
  });

  test("a slot that is still letting go does not cause a second reading", async () => {
    const { state, session, ahead } = setup();
    session.readAhead = async () => {
      state.reads++;
      state.slot = undefined;
      setTimeout(() => { state.slot = "read:9"; }, 3);
    };
    await ahead.tick();
    await ahead.tick();
    await ahead.tick();
    expect(state.reads).toBe(1);
  });
});

describe("the chat's slot", () => {
  const server = (status: string, slot: object) => async (url: string) =>
    url.includes("/models") ? { data: [{ id: "glimmer", status: { value: status } }] } : [{ id: 1 }, { id: 0, ...slot }];

  test("is only read when the model is loaded and free", async () => {
    const at = (status: string, slot: object) => chatSlot(server(status, slot), "http://127.0.0.1:8080/health", "glimmer");
    expect(await at("loaded", { id_task: 7, n_prompt_tokens: 90 })).toBe("7:90");
    expect(await at("loaded", {})).toBe("empty:0");
    expect(await at("loaded", { is_processing: true })).toBeUndefined();
    expect(await at("unloaded", {})).toBeUndefined();
    expect(await at("loading", {})).toBe("loading");
    expect(await chatSlot(async () => undefined, "http://127.0.0.1:8080/health", "glimmer")).toBeUndefined();
  });

  test("an unloaded model is not asked for its slots", async () => {
    const asked: string[] = [];
    await chatSlot(async (u) => { asked.push(u); return { data: [] }; }, "http://127.0.0.1:8080/health", "glimmer");
    expect(asked).toEqual(["http://127.0.0.1:8080/models"]);
  });

  test("needs one llama.cpp model with slots", () => {
    const pi = (llamacppSlots: boolean, primaryModel: string, codingModel?: string) =>
      chatModelId({ harnesses: { pi: { llamacppSlots, routing: { primaryModel, codingModel } } } } as unknown as Config);
    expect(pi(true, "llamacpp/glimmer:xhigh", "llamacpp/glimmer:xhigh")).toBe("glimmer");
    expect(pi(true, "llamacpp/glimmer")).toBe("glimmer");
    expect(pi(false, "llamacpp/glimmer")).toBeUndefined();
    expect(pi(true, "openai/gpt")).toBeUndefined();
    expect(pi(true, "llamacpp/glimmer", "llamacpp/other")).toBeUndefined();
  });
});

test("read_ahead is off by default, and does nothing without what it needs", async () => {
  expect(buildWebChannelConfig({ allowed_logins: ["o@github"] })?.readAhead).toBeUndefined();
  expect(buildWebChannelConfig({ allowed_logins: ["o@github"], read_ahead: true })?.readAhead).toBe(true);
  expect(() => buildWebChannelConfig({ allowed_logins: ["o@github"], read_ahead: "yes" })).toThrow();
  const memory = await openMemoryStore(":memory:");
  const handler = (settings: object, routing?: object) =>
    createWebHandler({
      config: { harnesses: { pi: { llamacppSlots: true, routing } } } as unknown as Config,
      persona: "tester", agentDir: tmpdir(), harnesses: [], memory,
      settings: { host: "127.0.0.1", port: 0, allowedLogins: ["Owner@github"], modelStatusUrl: "http://m.test/health", ...settings },
      inboxRoot: () => tmpdir(),
    });
  const routing = { primaryModel: "llamacpp/glimmer" };
  expect(handler({}, routing).readAhead).toBeUndefined();
  expect(handler({ readAhead: true }).readAhead).toBeUndefined();
  expect(handler({ readAhead: true }, routing).readAhead).toBeDefined();
  await memory.close();
});

describe("loading the model just chosen", () => {
  const load = async (
    status: string,
    { route = "llamacpp", model = "llamacpp/big:xhigh", coding, fail }: { route?: "llamacpp" | "basalt" | "deferred"; model?: string; coding?: string; fail?: boolean } = {},
  ) => {
    const asked: string[] = [];
    await loadPrimaryModel(
      {
        web: { modelStatusUrl: "http://llama.test/health" },
        harnesses: { pi: { llamacppSlots: true, routing: { primaryModel: model, codingModel: coding } } },
      } as unknown as Config,
      {
        route: async () => route,
        fetchImpl: (async (url: URL, init?: RequestInit) => {
          asked.push(`${init?.method ?? "GET"} ${url.pathname}${init?.body ? ` ${init.body}` : ""}`);
          if (fail) throw new Error("down");
          return Response.json({ data: [{ id: "big", status: { value: status } }, { id: "old", status: { value: "loaded" } }] });
        }) as unknown as typeof fetch,
      },
    );
    return asked;
  };

  test("asks the router once when it is not loaded, also with another coding model", async () => {
    const asked = ["GET /models", 'POST /models/load {"model":"big"}'];
    expect(await load("unloaded")).toEqual(asked);
    expect(await load("unloaded", { coding: "llamacpp/old" })).toEqual(asked);
  });

  test("leaves a loaded or loading one, an unknown one, another provider and Basalt alone", async () => {
    expect(await load("loaded")).toEqual(["GET /models"]);
    expect(await load("loading")).toEqual(["GET /models"]);
    expect(await load("unloaded", { model: "llamacpp/other" })).toEqual(["GET /models"]);
    expect(await load("unloaded", { model: "openrouter/big" })).toEqual([]);
    expect(await load("unloaded", { route: "basalt" })).toEqual([]);
    expect(await load("unloaded", { route: "deferred" })).toEqual([]);
  });

  test("a router that is down does not stop the switch", async () => {
    expect(await load("unloaded", { fail: true })).toEqual(["GET /models"]);
  });
});
