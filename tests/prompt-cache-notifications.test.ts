import { describe, expect, test } from "bun:test";

import { PromptCacheEpochManager } from "../src/orchestrator/promptCache.ts";
import type { HistoryTurn } from "../src/harnesses/types.ts";
import { buildNotificationContext } from "../src/persona/turnContext.ts";

const settings = { enabled: true, maxEpochBytes: 100_000 } as const;

const base = {
  settings,
  persona: "phantom",
  conversation: "web:owner",
  systemPrompt: "stable system",
  trusted: true,
  turnContext: "<phantombot_turn_context>now</phantombot_turn_context>",
} as const;

type Input = Parameters<PromptCacheEpochManager["prepare"]>[0];

function prepare(manager: PromptCacheEpochManager, history: HistoryTurn[], userMessage: string, extra: Partial<Input> = {}) {
  return manager.prepare({ ...base, history: [...history], userMessage, ...extra })!;
}

const note = (text: string): HistoryTurn => ({ role: "assistant", text: `[notification] ${text}` });

/** Warm an epoch with one exchange; returns the stored history. */
function warm(manager: PromptCacheEpochManager): HistoryTurn[] {
  const first = prepare(manager, [], "hello");
  manager.complete(first, "hi");
  return [
    { role: "user", text: "hello" },
    { role: "assistant", text: "hi" },
  ];
}

describe("prompt cache: out-of-band notifications", () => {
  test("a notification appended by another process keeps the epoch appending", () => {
    const manager = new PromptCacheEpochManager();
    const history = warm(manager);
    history.push(note("Time for a walk and some water."));

    const plan = prepare(manager, history, "done, walked 20 min");
    expect(plan.event).toBe("append");
    expect(plan.notifications).toEqual([note("Time for a walk and some water.")]);
    expect(plan.turnContext).toContain("Time for a walk and some water.");
    expect(plan.turnContext).toContain(base.turnContext);
    // The cached prefix is untouched: the notification is not in history.
    expect(plan.baseHistory).toEqual([]);
    expect(plan.epochTurns).toHaveLength(1);
  });

  test("the next turn still appends, with the notification in canonical history", () => {
    const manager = new PromptCacheEpochManager();
    const history = warm(manager);
    history.push(note("walk"), note("water"));

    const second = prepare(manager, history, "ok");
    manager.complete(second, "great");
    history.push({ role: "user", text: "ok" }, { role: "assistant", text: "great" });

    const third = prepare(manager, history, "and now?");
    expect(third.event).toBe("append");
    expect(third.notifications).toEqual([]);
    expect(third.turnContext).toBe(base.turnContext);
    // The earlier epoch turn keeps its notification context, so the prefix
    // re-renders byte-identically.
    expect(third.epochTurns[1]!.turnContext).toContain("walk");
    expect(third.epochTurns[1]!.turnContext).toContain("water");
  });

  test("any other history change still rebases", () => {
    const manager = new PromptCacheEpochManager();
    const history = warm(manager);
    history.push({ role: "assistant", text: "edited elsewhere" });

    const plan = prepare(manager, history, "next");
    expect(plan.event).toBe("rebase");
    expect(plan.reason).toBe("history_changed");
    expect(plan.notifications).toEqual([]);
  });

  test("a notification after rewritten history still rebases", () => {
    const manager = new PromptCacheEpochManager();
    const history = warm(manager);
    history[1] = { role: "assistant", text: "changed" };
    history.push(note("walk"));

    const plan = prepare(manager, history, "next");
    expect(plan.event).toBe("rebase");
    expect(plan.baseHistory).toContainEqual(note("walk"));
  });

  test("works at the history window limit", () => {
    const manager = new PromptCacheEpochManager();
    const first = prepare(manager, [], "hello", { historyLimit: 2 });
    manager.complete(first, "hi");
    // The store returns the last 2 rows: the reply and the notification.
    const window: HistoryTurn[] = [{ role: "assistant", text: "hi" }, note("walk")];

    const plan = prepare(manager, window, "done", { historyLimit: 2 });
    expect(plan.event).toBe("append");
    expect(plan.notifications).toEqual([note("walk")]);
  });
});

describe("buildNotificationContext", () => {
  test("is empty without notifications", () => {
    expect(buildNotificationContext([])).toBeUndefined();
  });

  test("lists each notification on one line", () => {
    const block = buildNotificationContext(["[notification] walk\nnow", "[notification] water"])!;
    expect(block).toContain("- [notification] walk now");
    expect(block).toContain("- [notification] water");
    expect(block.startsWith("<phantombot_turn_context>")).toBe(true);
  });
});
