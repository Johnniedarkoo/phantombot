import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Harness, HarnessChunk, HarnessRequest } from "../src/harnesses/types.ts";
import { openMemoryStore } from "../src/memory/store.ts";
import { clearPromptCacheEpochs } from "../src/orchestrator/promptCache.ts";
import { runTurn } from "../src/orchestrator/turn.ts";
import { recordDigest } from "../src/lib/turnDigest.ts";

class CapturingHarness implements Harness {
  readonly id = "fake";
  requests: HarnessRequest[] = [];
  async available(): Promise<boolean> {
    return true;
  }
  async *invoke(req: HarnessRequest): AsyncGenerator<HarnessChunk> {
    this.requests.push(req);
    yield { type: "done", finalText: `reply ${this.requests.length}` };
  }
}

let dir: string;
const prevEnabled = process.env.PHANTOMBOT_TURN_DIGEST;
const prevDir = process.env.PHANTOMBOT_TURN_DIGEST_DIR;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "phantombot-turn-notices-"));
  process.env.PHANTOMBOT_TURN_DIGEST = "1";
  process.env.PHANTOMBOT_TURN_DIGEST_DIR = join(dir, "digests");
  await writeFile(join(dir, "BOOT.md"), "# PhantomBot", "utf8");
  clearPromptCacheEpochs();
});

afterEach(async () => {
  if (prevEnabled === undefined) delete process.env.PHANTOMBOT_TURN_DIGEST;
  else process.env.PHANTOMBOT_TURN_DIGEST = prevEnabled;
  if (prevDir === undefined) delete process.env.PHANTOMBOT_TURN_DIGEST_DIR;
  else process.env.PHANTOMBOT_TURN_DIGEST_DIR = prevDir;
  clearPromptCacheEpochs();
  await rm(dir, { recursive: true, force: true });
});

async function turn(
  harness: CapturingHarness,
  memory: Awaited<ReturnType<typeof openMemoryStore>>,
  userMessage: string,
  enabled: boolean,
): Promise<HarnessRequest> {
  for await (const _ of runTurn({
    persona: "phantom",
    conversation: "web:owner",
    userMessage,
    agentDir: dir,
    workingDir: dir,
    memory,
    harnesses: [harness],
    idleTimeoutMs: 1_000,
    trusted: true,
    replyAudience: "private",
    promptCache: { enabled, maxEpochBytes: 80_000 },
  })) {
    // drain
  }
  return harness.requests.at(-1)!;
}

function digest(): void {
  recordDigest({
    persona: "phantom",
    conversation: "tick:19",
    origin: "task",
    trigger: "Daily nudge: walk and water",
    summary: "DIGEST-SENTINEL sent the walk reminder",
    startedAt: new Date(),
    actions: [],
  });
}

describe("per-turn notices and the prompt cache", () => {
  test("with caching on, a background digest goes into the turn context and the system prompt stays stable", async () => {
    const memory = await openMemoryStore(":memory:");
    const harness = new CapturingHarness();
    try {
      const first = await turn(harness, memory, "hello", true);
      digest();
      const second = await turn(harness, memory, "next", true);
      const third = await turn(harness, memory, "and then", true);

      expect(second.turnContext).toContain("DIGEST-SENTINEL");
      expect(second.systemPrompt).not.toContain("DIGEST-SENTINEL");
      expect(second.systemPrompt).toBe(first.systemPrompt);
      expect(third.systemPrompt).toBe(first.systemPrompt);
      // Shown once, then delivered.
      expect(third.turnContext ?? "").not.toContain("DIGEST-SENTINEL");
      // The epoch kept appending: the digest turn is in the cached prefix.
      expect(third.epochTurns?.length).toBe(2);
      expect(third.epochTurns?.[1]?.turnContext).toContain("DIGEST-SENTINEL");
    } finally {
      await memory.close();
    }
  });

  test("with caching off, the digest stays in the system prompt", async () => {
    const memory = await openMemoryStore(":memory:");
    const harness = new CapturingHarness();
    try {
      digest();
      const req = await turn(harness, memory, "hello", false);
      expect(req.systemPrompt).toContain("DIGEST-SENTINEL");
      expect(req.turnContext).toBeUndefined();
    } finally {
      await memory.close();
    }
  });
});
