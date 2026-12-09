import { expect, test } from "bun:test";
import { connectionWarner } from "../src/channels/agentroom/server.ts";

test("a server that stays down is warned about once an hour", () => {
  let t = 0;
  const w = connectionWarner(() => t);
  expect(w.failed("Unable to connect")).toBe("warn");
  t += 32_000;
  expect(w.failed("Unable to connect")).toBe("debug");
  expect(w.failed("HTTP 500")).toBe("warn");
  t += 60 * 60_000;
  expect(w.failed("HTTP 500")).toBe("warn");
  w.recovered();
  expect(w.failed("HTTP 500")).toBe("warn");
});
