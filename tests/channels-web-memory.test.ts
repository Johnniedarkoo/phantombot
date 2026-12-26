/** The owner's memory page: read, correct, forget, undo, and what a reply had. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Config } from "../src/config.ts";
import { type MemoryItem, notesIn, OwnerMemory } from "../src/channels/web/memory.ts";
import { createWebHandler } from "../src/channels/web/server.ts";
import { openDrawerStore } from "../src/memory/drawerSync.ts";
import { type MemoryStore, openMemoryStore } from "../src/memory/store.ts";
import { syncFactEmbeddings } from "../src/orchestrator/factRelevance.ts";

const WEB = "web:owner@github";
const CHATS = { web: WEB, telegram: "telegram:42" };
const persona = "tester";
let dir: string;
let config: Config;
let memory: MemoryStore;
let mine: OwnerMemory;

/** Vectors: one dimension per word, so texts that share words are near. */
const fetchImpl = (async (_url: string, init: { body: string }) => {
  const text = (JSON.parse(init.body) as { input: string }).input.toLowerCase();
  return Response.json({ data: [{ index: 0, embedding: ["bike", "red", "blue", "boat", "early"].map((w) => (text.includes(w) ? 1 : 0.01)) }] });
}) as unknown as typeof fetch;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "phantombot-web-memory-"));
  config = {
    memoryDbPath: join(dir, "memory.sqlite"),
    durableFacts: { enabled: true },
    channels: { telegram: { token: "", pollTimeoutS: 1, allowedUserIds: [42] } },
    embeddings: { provider: "openai-compatible", openaiCompatible: { baseUrl: "http://embed.test/v1", model: "words", apiKey: "", dims: 5, queryPrefix: "", documentPrefix: "" } },
  } as unknown as Config;
  memory = await openMemoryStore(config.memoryDbPath);
  mine = new OwnerMemory({ config, persona, memory, indexPath: join(dir, "index.sqlite"), fetchImpl });
});
afterEach(async () => {
  await memory.close();
  await rm(dir, { recursive: true, force: true }).catch(() => {});
});

const learn = (fact: string, source: "principal" | "unverified" = "principal", sourceTurnId = 1, conversation = WEB) =>
  memory.upsertDurableFact({ persona, conversation, fact, confidence: 0.8, source, sourceTurnId });
const note = async (content: string, origin = "memory/2026-12-01.md") => {
  const d = await openDrawerStore(config.memoryDbPath);
  try { return d.store.file({ persona, kind: "people", content, origin }); } finally { d.close(); }
};
const texts = (items: MemoryItem[]) => items.map((i) => i.text).sort();
const find = async (query: string, group?: string) => (await mine.list({ query, group }, CHATS)).items[0]!;

describe("the list", () => {
  test("has facts and notes with their origin, and keeps unconfirmed ones apart", async () => {
    await learn("Sam has a bike.");
    await learn("Sam may move.", "unverified");
    await learn("Sam sails.", "principal", 7, "cli:x");
    await note("Kim is Sam's sister.");
    const { items, counts, more } = await mine.list({}, CHATS);
    expect(texts(items)).toEqual(["Kim is Sam's sister.", "Sam has a bike.", "Sam sails."]);
    expect(counts).toEqual({ chats: 2, unconfirmed: 1, people: 1 });
    expect(more).toBe(false);
    expect((await find("bike")).message).toEqual({ chat: "web", id: 1 });
    expect((await find("sails")).message).toBeUndefined(); // not a chat the owner can open here
    expect((await find("KIM sister")).day).toBe("2026-12-01");
    expect(texts((await mine.list({ group: "unconfirmed" }, CHATS)).items)).toEqual(["Sam may move."]);
  });

  test("comes a page at a time", async () => {
    for (let i = 0; i < 60; i++) await learn(`Fact number ${i} here.`);
    const first = await mine.list({}, CHATS), second = await mine.list({ offset: 50 }, CHATS);
    expect([first.items.length, first.more, second.items.length, second.more]).toEqual([50, true, 10, false]);
    expect(new Set([...first.items, ...second.items].map((i) => i.ref)).size).toBe(60);
  });
});

describe("changing a fact", () => {
  test("forgotten: gone, not learned again from an old message, but again when said anew", async () => {
    const turn = () => memory.appendTurn({ persona, conversation: WEB, role: "user", text: "x" });
    await turn();
    await learn("Sam has a bike.");
    expect(await mine.change((await find("bike")).ref, "forget", "", CHATS)).toBeNull();
    await learn("sam has a bike");
    await learn("Sam has a bike.", "unverified", 99);
    expect(await memory.countDurableFacts(persona)).toBe(0);
    await learn("Sam has a bike.", "principal", 99);
    expect(await memory.countDurableFacts(persona)).toBe(1);
  });

  test("undo brings the same one back", async () => {
    await learn("Sam has a bike.");
    const before = await find("bike");
    await mine.change(before.ref, "forget", "", CHATS);
    expect(await mine.change(before.ref, "restore", "", CHATS)).toEqual(before);
    expect(await find("bike")).toEqual(before);
    await learn("Sam has a bike."); // the block is lifted too
    expect(await memory.countDurableFacts(persona)).toBe(1);
  });

  test("corrected: the new text counts as the owner's own, the old one stays away", async () => {
    await memory.appendTurn({ persona, conversation: WEB, role: "user", text: "x" });
    await learn("Sam's bike is red.", "unverified");
    const old = await find("bike", "unconfirmed");
    const now = await mine.change(old.ref, "correct", "Sam's bike is blue.", CHATS);
    expect(now).toMatchObject({ text: "Sam's bike is blue.", group: "chats", own: true });
    await learn("Sam's bike is red.");
    expect(texts((await mine.list({}, CHATS)).items)).toEqual(["Sam's bike is blue."]);
    const [fact] = await memory.topDurableFacts(persona, { limit: 5 });
    expect(fact).toMatchObject({ source: "principal", confidence: 1 });
  });

  test("a correction of case or full stop only keeps the fact", async () => {
    await learn("sam has a bike");
    const { ref } = await find("bike");
    expect(await mine.change(ref, "correct", "Sam has a bike.", CHATS)).toMatchObject({ ref, text: "Sam has a bike." });
  });

  test("a correction to something already known leaves one", async () => {
    await learn("Sam has a bike.");
    await learn("Sam owns a red bike.");
    await mine.change((await find("red")).ref, "correct", "Sam has a bike.", CHATS);
    expect(texts((await mine.list({}, CHATS)).items)).toEqual(["Sam has a bike."]);
  });

  test("confirmed: from then on it is used", async () => {
    await learn("Sam may move.", "unverified");
    expect(await mine.change((await find("move", "unconfirmed")).ref, "confirm", "", CHATS)).toMatchObject({ group: "chats" });
  });

  test("an unknown one changes nothing", async () => {
    expect(await mine.change("f12", "forget", "", CHATS)).toBeUndefined();
    expect(await mine.change("nabc", "forget", "", CHATS)).toBeUndefined();
    expect(await mine.change("", "forget", "", CHATS)).toBeUndefined();
  });
});

describe("changing a note", () => {
  test("forget, undo and correct, also back to words that were retired", async () => {
    await note("Kim is a baker.");
    const { ref } = await find("Kim");
    expect(await mine.change(ref, "forget", "", CHATS)).toBeNull();
    expect((await mine.list({}, CHATS)).items).toEqual([]);
    expect(await mine.change(ref, "restore", "", CHATS)).toMatchObject({ ref });
    const now = await mine.change(ref, "correct", "Kim is a doctor.", CHATS);
    expect(now).toMatchObject({ text: "Kim is a doctor.", group: "people", own: true });
    expect(await mine.change(now!.ref, "correct", "Kim is a baker.", CHATS)).toMatchObject({ ref, text: "Kim is a baker." });
    expect(texts((await mine.list({}, CHATS)).items)).toEqual(["Kim is a baker."]);
  });
});

test("facts that say nearly the same are found", async () => {
  await learn("Sam has a red bike.");
  await learn("The bike Sam rides is red.");
  await learn("Sam has a boat.");
  await syncFactEmbeddings({ config, persona, memory, indexPath: join(dir, "index.sqlite"), fetchImpl });
  expect(texts(await mine.similar((await find("rides")).ref, CHATS))).toEqual(["Sam has a red bike."]);
  expect(await mine.similar((await find("boat")).ref, CHATS)).toEqual([]);
});

test("a reply remembers what it had, and says what is gone since", async () => {
  await learn("Sam has a bike.");
  const kim = await note("Kim is a baker.");
  const bike = await find("bike");
  await mine.rememberShown(5, [bike.ref, `n${kim.id}`]);
  expect([...(await mine.shownCounts([4, 5, 6]))]).toEqual([[5, 2]]);
  await mine.change(bike.ref, "forget", "", CHATS);
  expect(await mine.shown(5, CHATS)).toMatchObject({ items: [{ text: "Kim is a baker." }], gone: 1 });
  expect(await mine.shown(6, CHATS)).toEqual({ items: [], gone: 0 });
});

test("notes are read back from the retrieved block", () => {
  expect(notesIn("Intro\n\n## drawers/people/00ff12ab34cd56ef.md\nKim\n\n## kb/x.md\ndrawers/people/11.md")).toEqual(["n00ff12ab34cd56ef"]);
  expect(notesIn(undefined)).toEqual([]);
});

describe("over the web", () => {
  const app = (logins: string[]) => {
    const handle = createWebHandler({
      config: { ...config, embeddings: { provider: "none" } } as Config, persona, agentDir: dir, harnesses: [], memory, inboxRoot: () => dir,
      settings: { host: "127.0.0.1", port: 0, allowedLogins: logins },
    });
    return async (path: string, body: object, headers: Record<string, string> = {}) => {
      const r = await handle(new Request(`http://127.0.0.1:7790/api/memory${path}`, { method: "POST", body: JSON.stringify(body), headers: { "tailscale-user-login": "owner@github", ...headers } }), "127.0.0.1");
      return { status: r.status, body: r.headers.get("content-type")?.includes("json") ? ((await r.json()) as any) : undefined };
    };
  };

  test("answers the only owner", async () => {
    await learn("Sam has a bike.");
    expect((await app(["owner@github"])("", { query: "bike" })).body.items).toHaveLength(1);
  });

  test("nothing when several people may log in, or from another page", async () => {
    await learn("Sam has a bike.");
    expect((await app(["owner@github", "guest@github"])("", {})).status).toBe(404);
    expect((await app(["owner@github"])("", {}, { origin: "https://elsewhere.test" })).status).toBe(403);
  });

  test("refuses an unknown action and an empty or endless text", async () => {
    const ask = app(["owner@github"]);
    expect((await ask("/change", { ref: "f1", action: "drop" })).status).toBe(400);
    expect((await ask("/change", { ref: "f1", action: "correct", text: "  " })).status).toBe(400);
    expect((await ask("/change", { ref: "f1", action: "correct", text: "x".repeat(1001) })).status).toBe(400);
    expect((await ask("/change", { ref: "f1", action: "forget" })).status).toBe(404);
    expect((await ask("/other", {})).status).toBe(404);
  });
});

test("the history says how many facts a reply had", async () => {
  await learn("Sam has a bike.");
  const { createWebSession } = await import("../src/channels/web/session.ts");
  const { ref } = await find("bike");
  await memory.appendTurn({ persona, conversation: WEB, role: "user", text: "a" });
  await memory.appendTurn({ persona, conversation: WEB, role: "assistant", text: "b" });
  await memory.appendTurn({ persona, conversation: WEB, role: "assistant", text: "c" });
  const rows = await memory.recentTurnsForConversationDisplay(persona, WEB, 5);
  await mine.rememberShown(rows[1]!.id, [ref]);
  const session = createWebSession({ config, persona, agentDir: dir, login: "owner@github", harnesses: [], memory, inboxDir: dir, ownerMemory: mine });
  const history = await session.history(10);
  expect(history.map((m) => m.facts)).toEqual([undefined, 1, undefined]);
  expect(history[1]!.id).toBe(rows[1]!.id);
});
