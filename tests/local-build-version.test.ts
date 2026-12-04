import { expect, test } from "bun:test";
import { runUpdate } from "../src/cli/update.ts";
import { runUpdateFlow } from "../src/lib/updateNotify.ts";
import { hasUpstreamUpdate, VERSION } from "../src/version.ts";

const local = "1.1.430-local+g78085f94234c.dirty";

test("local builds compare offers to their upstream release base", () => {
  expect(hasUpstreamUpdate(local, "1.1.528")).toBe(true);
  expect(hasUpstreamUpdate(local, "1.1.430")).toBe(false);
  expect(hasUpstreamUpdate(local, "1.1.429")).toBe(false);
  expect(hasUpstreamUpdate("1.1.430", "1.1.429")).toBe(true);
});

test("CLI force and chat update refuse source builds before fetching", async () => {
  const fetchImpl = Object.assign(async () => {
    throw new Error("source install must not fetch");
  }, { preconnect() {} });
  for (const currentVersion of [local, VERSION]) {
    expect(await runUpdate({ currentVersion, force: true, fetchImpl })).toBe(1);
    const result = await runUpdateFlow({
      config: {} as Parameters<typeof runUpdateFlow>[0]["config"],
      currentVersion,
      chatId: 1,
      fetchImpl,
    });
    expect(result.reply).toContain("Self-update is disabled");
    expect(result.restart).toBeUndefined();
  }
});
