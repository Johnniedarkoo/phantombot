import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createWebSession, type WebEvent } from "../src/channels/web/session.ts";
import type { Config } from "../src/config.ts";
import type { HarnessChunk } from "../src/harnesses/types.ts";
import {
  piSteeringExtension,
  steeringTranscriptText,
  TurnSteering,
} from "../src/lib/turnSteering.ts";
import { openMemoryStore, type MemoryStore } from "../src/memory/store.ts";
import type { TurnInput } from "../src/orchestrator/turn.ts";

let workdir: string;
let memory: MemoryStore;

beforeEach(async () => {
  workdir = await mkdtemp(join(tmpdir(), "phantombot-steer-"));
  memory = await openMemoryStore(":memory:");
});
afterEach(async () => {
  await memory.close();
  await rm(workdir, { recursive: true, force: true });
});

const lines = (file: string) =>
  readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));

describe("TurnSteering", () => {
  test("keeps submission order and writes pending items to each new inbox", () => {
    const s = new TurnSteering();
    s.add("steer", "one");
    s.add("queue", "two");
    const first = join(workdir, "a.jsonl");
    s.attach(first);
    s.add("steer", "three");
    expect(lines(first).map((l) => l.text)).toEqual(["one", "two", "three"]);
    s.mark(s.items[0]!.id, "delivered");
    s.mark(s.items[1]!.id, "accepted");
    s.detach();
    // A retry spawn sees what was not delivered, in order; accepted goes back to pending.
    const second = join(workdir, "b.jsonl");
    s.attach(second);
    expect(lines(second).map((l) => [l.text, l.mode])).toEqual([["two", "queue"], ["three", "steer"]]);
    s.mark(s.items[0]!.id, "pending");
    expect(s.items[0]!.state).toBe("delivered");
  });

  test("close reports missed items and refuses more", () => {
    const s = new TurnSteering();
    s.add("steer", "a");
    s.add("steer", "b");
    s.mark(s.items[0]!.id, "delivered");
    expect(s.close().map((i) => i.text)).toEqual(["b"]);
    expect(s.items[1]!.state).toBe("undelivered");
    expect(s.add("steer", "c")).toBeUndefined();
  });

  test("delivered instructions follow the prompt once in the transcript", () => {
    expect(steeringTranscriptText("Do X", [])).toBe("Do X");
    expect(steeringTranscriptText("Do X", [
      { id: "1", mode: "steer", text: "use Y", state: "delivered" },
      { id: "2", mode: "queue", text: "then Z", state: "delivered" },
    ])).toBe("Do X\n\n[steer] use Y\n\n[follow-up] then Z");
  });
});

describe("piSteeringExtension", () => {
  function fakePi() {
    const handlers = new Map<string, (event: unknown) => void>();
    const sent: Array<[string, string | undefined]> = [];
    const pi = {
      on: (name: string, h: (event: unknown) => void) => handlers.set(name, h),
      sendUserMessage: (text: string, opts?: { deliverAs?: string }) => sent.push([text, opts?.deliverAs]),
    };
    return { pi, handlers, sent };
  }

  test("hands inbox lines to Pi's queues and reports delivery at the boundary", () => {
    const { pi, handlers, sent } = fakePi();
    let inbox = "";
    const out: unknown[] = [];
    piSteeringExtension(pi as never, "inbox", (l) => out.push(JSON.parse(l)), () => inbox, 10_000);
    inbox += JSON.stringify({ id: "s1", mode: "steer", text: "look at b.txt" }) + "\n";
    handlers.get("agent_start")!({});
    expect(sent).toEqual([["look at b.txt", "steer"]]);
    expect(out).toEqual([{ type: "phantombot_steer", id: "s1", state: "accepted" }]);
    handlers.get("message_start")!({ message: { role: "user", content: [{ type: "text", text: "look at b.txt" }] } });
    expect(out.at(-1)).toEqual({ type: "phantombot_steer", id: "s1", state: "delivered" });
    handlers.get("agent_end")!({});
  });

  test("an instruction Pi did not take before agent_end goes back to pending", () => {
    const { pi, handlers, sent } = fakePi();
    const inbox = JSON.stringify({ id: "q1", mode: "queue", text: "and then?" }) + "\n";
    const out: Array<{ state: string }> = [];
    piSteeringExtension(pi as never, "inbox", (l) => out.push(JSON.parse(l)), () => inbox, 10_000);
    handlers.get("agent_start")!({});
    expect(sent).toEqual([["and then?", "followUp"]]);
    handlers.get("agent_end")!({});
    expect(out.map((o) => o.state)).toEqual(["accepted", "pending"]);
  });
});

describe("web session steering", () => {
  const config = {} as Config;
  function gate() {
    let open!: () => void;
    const p = new Promise<void>((r) => (open = r));
    return { p, open };
  }

  function session(runTurnImpl: (input: TurnInput) => AsyncIterable<HarnessChunk>) {
    const events: WebEvent[] = [];
    const s = createWebSession({
      config, persona: "tester", agentDir: workdir, login: "owner@github",
      harnesses: [], memory, inboxDir: workdir, runTurnImpl,
    });
    s.subscribe((e) => events.push(e));
    return { s, events };
  }

  test("steers during a turn are delivered in order and stored once with the prompt", async () => {
    const step = gate();
    const seen: string[] = [];
    const { s, events } = session(async function* (input) {
      yield { type: "progress", note: "read: a.txt", tool: { title: "read: a.txt" } } as HarnessChunk;
      await step.p;
      // The harness's boundary: deliver everything queued so far, in order.
      for (const item of input.steering!.items) {
        input.steering!.mark(item.id, "delivered");
        seen.push(item.text);
      }
      await memory.appendTurnPair(
        { persona: input.persona, conversation: input.conversation, role: "user",
          text: steeringTranscriptText(input.userMessage, input.steering!.delivered()) },
        { persona: input.persona, conversation: input.conversation, role: "assistant", text: "Done with b" },
      );
      yield { type: "done", finalText: "Done with b" };
    });
    s.startTurn({ text: "Do a", images: [] }, "Do a");
    expect(s.steer("steer", "use b instead")).toMatchObject({ status: "accepted" });
    expect(s.steer("steer", "and be brief")).toMatchObject({ status: "accepted" });
    expect(s.snapshot()?.steers?.map((x) => x.state)).toEqual(["pending", "pending"]);
    step.open();
    await s.idle();
    expect(seen).toEqual(["use b instead", "and be brief"]);
    const history = await s.history(10);
    expect(history.map((h) => h.text)).toEqual(["Do a\n\n[steer] use b instead\n\n[steer] and be brief", "Done with b"]);
    const steerEvents = events.filter((e) => e.type === "steer");
    expect(steerEvents.at(-1)).toMatchObject({ steer: { text: "and be brief", state: "delivered" } });
  });

  test("an instruction the turn finished before taking starts the next turn", async () => {
    const step = gate();
    const prompts: string[] = [];
    const { s, events } = session(async function* (input) {
      prompts.push(input.userMessage);
      if (prompts.length === 1) await step.p;
      yield { type: "done", finalText: `reply ${prompts.length}` };
    });
    s.startTurn({ text: "first", images: [] }, "first");
    s.steer("queue", "second");
    step.open();
    await s.idle();
    await Bun.sleep(0);
    await s.idle();
    expect(prompts).toEqual(["first", "second"]);
    expect(events.filter((e) => e.type === "steer").map((e) => (e as { steer: { state: string } }).steer.state))
      .toEqual(["pending", "undelivered", "carried"]);
  });

  test("with no turn running, an instruction is an ordinary message", async () => {
    const { s } = session(async function* () {
      yield { type: "done", finalText: "ok" };
    });
    expect(s.steer("steer", "hello")).toMatchObject({ status: "started" });
    await s.idle();
  });

  test("stop leaves pending instructions undelivered and the next message works", async () => {
    const { s, events } = session(async function* (input) {
      await new Promise<void>((resolve) => input.signal!.addEventListener("abort", () => resolve()));
    });
    s.startTurn({ text: "long job", images: [] }, "long job");
    s.steer("steer", "change course");
    expect(s.stop()).toBe(true);
    expect(s.steer("steer", "too late")).toMatchObject({ status: "rejected" });
    await s.idle();
    expect(s.busy).toBe(false);
    const last = events.filter((e) => e.type === "steer").at(-1) as { steer: { state: string; text: string } };
    expect(last.steer).toMatchObject({ text: "change course", state: "undelivered" });
    expect(s.steer("steer", "new start")).toMatchObject({ status: "started" });
  });
});
