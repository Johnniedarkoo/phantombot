import { describe, expect, test } from "bun:test";
import { llamacppSlotRole } from "../src/harnesses/pi.ts";
import {
  llamacppSlotFromEnv,
  withLlamacppSlot,
} from "../pi-extension/dynamic-context/tools.ts";

describe("llama.cpp slot pinning", () => {
  test("conversation turns use the chat slot", () => {
    expect(llamacppSlotRole({ conversation: "web:me" })).toBe("chat");
    expect(llamacppSlotRole({ conversation: "telegram:1", toolsMode: "full" as never })).toBe("chat");
  });

  test("task wakes, nightly work and tool-less side calls use the background slot", () => {
    expect(llamacppSlotRole({ conversation: "tick:21" })).toBe("background");
    expect(llamacppSlotRole({ conversation: "tick:21:review" })).toBe("background");
    expect(llamacppSlotRole({ conversation: "system:nightly:2026-12-09:compact" })).toBe("background");
    expect(llamacppSlotRole({ conversation: "web:me", toolsMode: "none" })).toBe("background");
    expect(llamacppSlotRole({})).toBe("background");
    expect(llamacppSlotRole({ toolsMode: "none", threatJudge: true })).toBe("judge");
  });

  test("the extension maps the role to a slot id", () => {
    expect(llamacppSlotFromEnv({ PHANTOMBOT_LLAMACPP_SLOT: "chat" })).toBe(0);
    expect(llamacppSlotFromEnv({ PHANTOMBOT_LLAMACPP_SLOT: "background" })).toBe(1);
    expect(llamacppSlotFromEnv({})).toBeUndefined();
    expect(llamacppSlotFromEnv({ PHANTOMBOT_LLAMACPP_SLOT: "judge" })).toBe(2);
    expect(llamacppSlotFromEnv({ PHANTOMBOT_LLAMACPP_SLOT: "2" })).toBeUndefined();
  });

  test("only llamacpp requests get id_slot", () => {
    const payload = { model: "qwen", messages: [] };
    expect(withLlamacppSlot(payload, "llamacpp", 1)).toEqual({ ...payload, id_slot: 1 });
    expect(withLlamacppSlot(payload, "openrouter", 1)).toBeUndefined();
    expect(withLlamacppSlot(payload, "llamacpp", undefined)).toBeUndefined();
    expect(withLlamacppSlot("raw", "llamacpp", 0)).toBeUndefined();
  });
});
