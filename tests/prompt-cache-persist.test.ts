import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PromptCacheEpochManager } from "../src/orchestrator/promptCache.ts";
import type { HistoryTurn } from "../src/harnesses/types.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function manager(dir: string): PromptCacheEpochManager {
  const m = new PromptCacheEpochManager();
  m.persistDir = () => dir;
  return m;
}

const input = (history: HistoryTurn[], userMessage: string, persist = true) => ({
  settings: { enabled: true, maxEpochBytes: 100_000, persist },
  persona: "phantom",
  conversation: "web:owner",
  systemPrompt: "stable system",
  trusted: true,
  turnContext: "<ctx>now</ctx>",
  history,
  userMessage,
});

const exchange: HistoryTurn[] = [
  { role: "user", text: "hello" },
  { role: "assistant", text: "hi" },
];

describe("prompt cache: persisted epochs", () => {
  test("a new process continues the saved epoch instead of rebuilding", () => {
    const dir = mkdtempSync(join(tmpdir(), "pb-pc-"));
    dirs.push(dir);
    const first = manager(dir);
    first.complete(first.prepare(input([], "hello"))!, "hi");

    const plan = manager(dir).prepare(input(exchange, "next"))!;
    expect(plan.event).toBe("append");
    expect(plan.epochTurns).toHaveLength(1);
    expect(plan.epochTurns[0]!.turnContext).toBe("<ctx>now</ctx>");
  });

  test("a saved epoch that no longer matches history is rebuilt", () => {
    const dir = mkdtempSync(join(tmpdir(), "pb-pc-"));
    dirs.push(dir);
    const first = manager(dir);
    first.complete(first.prepare(input([], "hello"))!, "hi");

    const edited: HistoryTurn[] = [exchange[0]!, { role: "assistant", text: "changed" }];
    const plan = manager(dir).prepare(input(edited, "next"))!;
    expect(plan.event).toBe("rebase");
    expect(plan.reason).toBe("history_changed");
  });

  test("an unreadable file is ignored", () => {
    const dir = mkdtempSync(join(tmpdir(), "pb-pc-"));
    dirs.push(dir);
    const first = manager(dir);
    first.complete(first.prepare(input([], "hello"))!, "hi");
    for (const f of readdirSync(dir)) writeFileSync(join(dir, f), "{not json");

    const plan = manager(dir).prepare(input(exchange, "next"))!;
    expect(plan.event).toBe("new");
  });

  test("nothing is written when persistence is off", () => {
    const dir = mkdtempSync(join(tmpdir(), "pb-pc-"));
    dirs.push(dir);
    const m = manager(dir);
    m.complete(m.prepare(input([], "hello", false))!, "hi");
    expect(readdirSync(dir)).toEqual([]);
  });

  test("invalidating removes the saved epoch", () => {
    const dir = mkdtempSync(join(tmpdir(), "pb-pc-"));
    dirs.push(dir);
    const m = manager(dir);
    m.complete(m.prepare(input([], "hello"))!, "hi");
    m.invalidate(input([], ""), "threat_hold");
    expect(readdirSync(dir)).toEqual([]);
  });
});
