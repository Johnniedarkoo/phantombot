/**
 * Tests for the always-on credentials section.
 *
 * Lives in every persona's system prompt — same rationale as the memory
 * tools section. The agent must consistently know where credentials are and
 * how to save one, regardless of which persona is loaded.
 *
 * The other half is a limit: it looks in the vault and its own notes, lets
 * tools use their own sign-in, and otherwise asks. It never goes hunting.
 */

import { describe, expect, test } from "bun:test";
import {
  CREDENTIALS_SECTION,
  buildSystemPrompt,
} from "../src/persona/builder.ts";

const channelCtx = {
  channel: "cli",
  conversationId: "cli:default",
  timestamp: new Date("2026-05-07T12:00:00Z"),
};

describe("buildSystemPrompt — credentials section", () => {
  test("always appends the credentials section", () => {
    const prompt = buildSystemPrompt(
      { boot: "I am test", identitySource: "BOOT.md" },
      channelCtx,
    );
    expect(prompt).toContain("# Credentials");
    expect(prompt).toContain("## Where to look");
    expect(prompt).toContain("## Not there? Ask");
    expect(prompt).toContain("## Saving one");
  });

  test("names the vault as the canonical, always-used secrets store", () => {
    // The whole point of #253: the vault is where secrets ALWAYS live.
    expect(CREDENTIALS_SECTION).toMatch(/phantombot vault/i);
    expect(CREDENTIALS_SECTION).toMatch(/always/i);
    expect(CREDENTIALS_SECTION).toMatch(/encrypted/i);
  });

  test("lists where to look: environment, vault, a tool's own sign-in, notes", () => {
    expect(CREDENTIALS_SECTION).toContain("process.env");
    expect(CREDENTIALS_SECTION).toContain("phantombot vault list");
    expect(CREDENTIALS_SECTION).toContain("phantombot memory search");
    expect(CREDENTIALS_SECTION).toMatch(/Run the tool; don't open its key or token\s+files/);
  });

  test("does not license a hunt: elsewhere is off limits, and it asks instead", () => {
    const limit = CREDENTIALS_SECTION.slice(CREDENTIALS_SECTION.indexOf("## Not there? Ask"));
    expect(limit).toMatch(/Do not search anywhere else/);
    for (const place of [/browser profiles/, /keychains/, /password\s+managers/, /git history/, /other personas'/]) expect(limit).toMatch(place);
    expect(CREDENTIALS_SECTION).not.toMatch(/follow your nose|resourceful|scan widely|lazy path|not a\s+cage/i);
  });

  test("a secret it comes across is not used or collected", () => {
    expect(CREDENTIALS_SECTION).toMatch(/come across a secret[^.]*don't use it, copy it\s+or save it/);
    expect(CREDENTIALS_SECTION).not.toMatch(/in\s+the\s+wild/i);
  });

  test("documents the vault set/get/list/unset CLI as the safe-write path", () => {
    expect(CREDENTIALS_SECTION).toContain("phantombot vault set");
    expect(CREDENTIALS_SECTION).toContain("phantombot vault get");
    expect(CREDENTIALS_SECTION).toContain("phantombot vault list");
    expect(CREDENTIALS_SECTION).toContain("phantombot vault unset");
  });

  test("explicitly forbids `echo … >> ~/.env`", () => {
    expect(CREDENTIALS_SECTION).toMatch(/NEVER `echo.*>> ~\/\.env`/);
  });

  test("forbids echoing values back (acknowledge by name only)", () => {
    expect(CREDENTIALS_SECTION).toContain("ACKNOWLEDGE BY NAME ONLY");
    expect(CREDENTIALS_SECTION).toContain("Do not\necho the value back");
  });

  test("does not document phantombot notify (lives in NOTIFICATION_SECTION)", () => {
    // `phantombot notify` was previously misfiled under credentials. It
    // belongs to its own section now — credentials stays focused on
    // finding and saving secrets.
    expect(CREDENTIALS_SECTION).not.toContain("phantombot notify");
  });

  test("credentials section comes after the memory tools section", () => {
    const prompt = buildSystemPrompt(
      { boot: "I am test", identitySource: "BOOT.md" },
      channelCtx,
    );
    const memIdx = prompt.indexOf("# Memory tools");
    const credIdx = prompt.indexOf("# Credentials");
    expect(memIdx).toBeGreaterThan(-1);
    expect(credIdx).toBeGreaterThan(-1);
    expect(credIdx).toBeGreaterThan(memIdx);
  });

  test("persona-supplied tools.md still comes BEFORE both built-in sections", () => {
    const prompt = buildSystemPrompt(
      {
        boot: "I am test",
        identitySource: "BOOT.md",
        tools: "Use the kettle.",
        toolsSource: "tools.md",
      },
      channelCtx,
    );
    const toolsIdx = prompt.indexOf("# Tools available to you");
    const memIdx = prompt.indexOf("# Memory tools");
    const credIdx = prompt.indexOf("# Credentials");
    expect(toolsIdx).toBeLessThan(memIdx);
    expect(toolsIdx).toBeLessThan(credIdx);
  });
});
