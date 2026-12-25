import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";

import type { Config } from "../src/config.ts";
import { fold, type ChatPage, type SearchResult } from "../src/channels/web/search.ts";
import { createWebHandler } from "../src/channels/web/server.ts";
import { harnessTextFor } from "../src/channels/web/session.ts";
import { openMemoryStore, type MemoryStore } from "../src/memory/store.ts";

const WEB = "web:owner@github";
const TELEGRAM = "telegram:42";
let memory: MemoryStore;
beforeEach(async () => { memory = await openMemoryStore(":memory:"); });
afterEach(() => memory.close());

const add = (conversation: string, role: "user" | "assistant", text: string, extra: object = {}) =>
  memory.appendTurn({ persona: "tester", conversation, role, text, ...extra });

function app(opts: { logins?: string[]; users?: number[] } = {}) {
  const handle = createWebHandler({
    config: { channels: { telegram: { token: "", pollTimeoutS: 1, allowedUserIds: opts.users ?? [42] } } } as unknown as Config,
    persona: "tester", agentDir: tmpdir(), harnesses: [], memory, inboxRoot: () => tmpdir(),
    settings: { host: "127.0.0.1", port: 0, allowedLogins: opts.logins ?? ["Owner@github"] },
  });
  const ask = (path: string, init: RequestInit = {}) =>
    handle(new Request(`http://127.0.0.1:7790${path}`, { ...init, headers: { "tailscale-user-login": "owner@github" } }), "127.0.0.1");
  return {
    ask,
    search: async (query: string, before?: number) =>
      (await (await ask("/api/search", { method: "POST", body: JSON.stringify({ query, before }) })).json()) as { results: SearchResult[]; more: boolean },
    page: async (query: string) => (await (await ask(`/api/history?${query}`)).json()) as ChatPage,
  };
}

describe("searching the chat", () => {
  test("finds every word in any order, whatever the case or accents, newest first", async () => {
    await add(WEB, "user", "Een café in Zürich");
    await add(WEB, "assistant", "Nothing here");
    await add(TELEGRAM, "assistant", "ZURICH has a **Cafe** too");
    const { results, more } = await app().search("zürich cafe");
    expect(results.map((r) => [r.chat, r.role, r.snippet])).toEqual([
      ["telegram", "assistant", "ZURICH has a Cafe too"],
      ["web", "user", "Een café in Zürich"],
    ]);
    expect(more).toBe(false);
  });

  test("the snippet is cut around the find, and says so", async () => {
    await add(WEB, "assistant", `${"before ".repeat(40)}lighthouse ${"after ".repeat(60)}`);
    const { snippet } = (await app().search("lighthouse")).results[0]!;
    expect(snippet).toMatch(/^…before .*lighthouse after .*…$/);
    expect(snippet.length).toBeLessThan(160);
  });

  test("not in the notes for the model, but in the address of a link", async () => {
    await add(WEB, "user", harnessTextFor("hello", ["/inbox/speech.jpg"], { dictated: true, spoken: true }));
    await add(WEB, "assistant", "See [the page](https://example.org/lighthouse)");
    const { search } = app();
    expect((await search("speech")).results).toEqual([]);
    expect((await search("hello")).results[0]!.snippet).toBe("hello");
    expect((await search("lighthouse")).results[0]!.snippet).toContain("example.org/lighthouse");
  });

  test("a notification in both chats is one result", async () => {
    await add(TELEGRAM, "assistant", "Backup failed", { origin: "notification" });
    await add(WEB, "assistant", "Backup failed", { origin: "notification" });
    expect((await app().search("backup")).results.map((r) => r.chat)).toEqual(["web"]);
  });

  test("more results come a page at a time", async () => {
    for (let i = 0; i < 40; i++) await add(WEB, "user", `match ${i}`);
    const { search } = app();
    const first = await search("match");
    expect(first.results).toHaveLength(30);
    expect(first.more).toBe(true);
    const rest = await search("match", first.results.at(-1)!.id);
    expect(rest.results.map((r) => r.snippet).at(-1)).toBe("match 0");
    expect(rest).toMatchObject({ more: false, results: { length: 10 } });
  });

  test("never in another person's chat, nor in Telegram when it is not sure whose that is", async () => {
    await add(WEB, "user", "secret one");
    await add("web:other@github", "user", "secret two");
    await add(TELEGRAM, "user", "secret three");
    await add("telegram:-100", "user", "secret group");
    const found = async (a: ReturnType<typeof app>) => (await a.search("secret")).results.map((r) => r.snippet);
    expect(await found(app())).toEqual(["secret three", "secret one"]);
    expect(await found(app({ logins: ["owner@github", "other@github"] }))).toEqual(["secret one"]);
    expect(await found(app({ users: [42, 43] }))).toEqual(["secret one"]);
    expect((await app({ users: [] }).ask("/api/history?chat=telegram&around=1")).status).toBe(404);
  });

  test("an empty or oversized search", async () => {
    await add(WEB, "user", "x");
    const { search, ask } = app();
    expect((await search("  ")).results).toEqual([]);
    expect((await ask("/api/search", { method: "POST", body: JSON.stringify({ query: "x".repeat(201) }) })).status).toBe(413);
  });
});

test("reading the chat around a result, and on from there", async () => {
  for (let i = 1; i <= 60; i++) {
    await add(WEB, i % 2 ? "user" : "assistant", `m${i}`);
    await add(TELEGRAM, "user", "other");
  }
  const { page, search, ask } = app();
  const { id } = (await search("m30")).results[0]!;
  const texts = (p: ChatPage) => [p.messages[0]?.text, p.messages.at(-1)?.text, p.older, p.newer];
  const around = await page(`chat=web&around=${id}`);
  expect(texts(around)).toEqual(["m15", "m45", true, true]);
  expect(texts(await page(`chat=web&before=${around.messages[0]!.id}`))).toEqual(["m1", "m14", false, true]);
  expect(texts(await page(`chat=web&after=${around.messages.at(-1)!.id}`))).toEqual(["m46", "m60", true, false]);
  expect((await ask("/api/history?chat=web")).status).toBe(404);
  expect((await ask("/api/history?chat=other&around=1")).status).toBe(404);
});

test("folding keeps every character in its place", () => {
  for (const s of ["Één İstanbul ß 🎙️ ﬁ", "가각"]) expect(fold(s)).toHaveLength(s.length);
});
