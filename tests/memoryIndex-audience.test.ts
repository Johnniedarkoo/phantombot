import { describe, expect, test } from "bun:test";
import { roomAudience, turnAudience } from "../src/lib/memoryIndex.ts";

describe("conversation audience", () => {
  test("a web chat is a private one-to-one room", () => {
    expect(roomAudience("web:someone@example.com")).toBe("private");
    expect(turnAudience("web:someone@example.com")).toBe("private");
  });

  test("an unknown shape still reads as multi-party", () => {
    expect(roomAudience("web:a:b")).toBe("multi-party");
  });
});
