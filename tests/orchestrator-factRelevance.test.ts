/** Durable facts chosen by the message: which, for whom, and what if it fails. */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type Config, DEFAULT_DURABLE_FACTS } from "../src/config.ts";
import { type MemoryStore, openMemoryStore } from "../src/memory/store.ts";
import { pullDurableFacts } from "../src/orchestrator/durableFacts.ts";
import {
  makeFactChooser,
  syncFactEmbeddings,
} from "../src/orchestrator/factRelevance.ts";

const PERSONA = "phantom";
const WEB = "web:sam@example.com";
const WORDS = ["bike", "cheese", "boat", "piano"];

let dir: string;
let memory: MemoryStore;
let calls: string[];
let down: boolean;

const config = {
  durableFacts: { ...DEFAULT_DURABLE_FACTS, maxInjected: 2 },
  embeddings: {
    provider: "openai-compatible",
    openaiCompatible: {
      baseUrl: "http://embed.test/v1",
      model: "words",
      dims: 5,
      queryPrefix: "",
      documentPrefix: "",
    },
  },
} as unknown as Config;

/** One dimension per known word, so "nearest" is easy to read in a test. */
const fetchImpl = (async (_url: string, init: { body: string }) => {
  const text = (JSON.parse(init.body) as { input: string }).input;
  calls.push(text);
  if (down) return Response.json({ error: "down" }, { status: 503 });
  const embedding = [...WORDS.map((w) => (text.includes(w) ? 1 : 0)), 0.1];
  return Response.json({ data: [{ index: 0, embedding }] });
}) as unknown as typeof fetch;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "phantombot-fact-relevance-"));
  memory = await openMemoryStore(":memory:");
  calls = [];
  down = false;
});

afterEach(async () => {
  await memory.close();
  await rm(dir, { recursive: true, force: true });
});

const opts = () => ({
  config,
  persona: PERSONA,
  indexPath: join(dir, "index.sqlite"),
  fetchImpl,
});

async function learn(
  fact: string,
  confidence: number,
  source: "principal" | "unverified" = "principal",
): Promise<void> {
  await memory.upsertDurableFact({
    persona: PERSONA,
    conversation: WEB,
    fact,
    confidence,
    source,
  });
}

const pull = (query: string, conversation = WEB) =>
  pullDurableFacts({
    persona: PERSONA,
    conversation,
    memory,
    settings: config.durableFacts!,
    choose: makeFactChooser({ ...opts(), conversation, query }),
  });

async function learnAll(): Promise<void> {
  await learn("Sam is always early.", 1);
  await learn("Sam is tall.", 1);
  await learn("Sam's bike is red.", 0.6);
  await learn("Sam sold the boat.", 0.6);
}

describe("facts chosen by the message", () => {
  test("a fitting fact beats a more certain one", async () => {
    await learnAll();
    expect((await syncFactEmbeddings({ ...opts(), memory })).embedded).toBe(4);
    const block = await pull("what colour is my bike?");
    expect(block).toContain("Sam's bike is red.");
    expect(block).not.toContain("Sam sold the boat.");
  });

  test("unverified facts take no part", async () => {
    await learnAll();
    await learn("The bike has a flat tyre.", 0.9, "unverified");
    expect((await syncFactEmbeddings({ ...opts(), memory })).embedded).toBe(4);
    expect(await pull("how is my bike?")).not.toContain("flat tyre");
  });

  test("a room with others in it keeps the fixed facts and asks nothing", async () => {
    await learnAll();
    await syncFactEmbeddings({ ...opts(), memory });
    calls = [];
    const block = await pull("what colour is the bike?", "telegram:-100");
    expect(block).toContain("Sam is always early.");
    expect(block).not.toContain("bike");
    expect(calls).toEqual([]);
  });

  test("falls back to the old ranking without vectors or without the embedder", async () => {
    await learnAll();
    expect(await pull("my bike")).toContain("Sam is always early.");
    await syncFactEmbeddings({ ...opts(), memory });
    down = true;
    expect(await pull("my bike")).toContain("Sam is always early.");
  });

  test("a fact without a vector yet does not break the choice", async () => {
    await learnAll();
    await syncFactEmbeddings({ ...opts(), memory });
    await learn("Sam plays the piano.", 0.9);
    expect(await pull("my bike")).toContain("Sam's bike is red.");
  });
});

describe("keeping the vectors up to date", () => {
  test("embeds only new facts and drops those that are gone", async () => {
    await learnAll();
    await syncFactEmbeddings({ ...opts(), memory });
    calls = [];
    await learn("Sam likes cheese.", 0.9);
    expect(await syncFactEmbeddings({ ...opts(), memory })).toEqual({
      embedded: 1,
      failed: 0,
      removed: 0,
    });
    expect(calls).toEqual(["Sam likes cheese."]);

    const later = new Date(Date.now() + 60_000).toISOString();
    await memory.pruneExpiredDurableFacts(PERSONA, {
      principal: later,
      self: later,
      other: later,
      unverified: later,
    });
    expect((await syncFactEmbeddings({ ...opts(), memory })).removed).toBe(5);
  });

  test("stops at a failure and finishes on the next pass", async () => {
    await learnAll();
    down = true;
    expect(await syncFactEmbeddings({ ...opts(), memory })).toEqual({
      embedded: 0,
      failed: 1,
      removed: 0,
    });
    expect(calls).toHaveLength(1);
    down = false;
    expect((await syncFactEmbeddings({ ...opts(), memory })).embedded).toBe(4);
  });
});
