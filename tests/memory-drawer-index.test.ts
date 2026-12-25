/**
 * #758 — drawer rows in the search index.
 *
 * Before this, `memory search` found a drawer entry only through the daily
 * note it was captured in, so a corrected entry lost to its older wording.
 * These tests pin the search index and the commitment close verbs.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  runMemoryDrawers,
  runMemoryGet,
  runMemorySearch,
} from "../src/cli/memory.ts";
import { MemoryIndex } from "../src/lib/memoryIndex.ts";
import { buildNightlyStagePrompt } from "../src/lib/nightly.ts";
import {
  drawerIndexPath,
  readDrawerPath,
  syncDrawerIndex,
} from "../src/memory/drawerIndex.ts";
import { openDrawerStore } from "../src/memory/drawerSync.ts";
import { retrieveContext } from "../src/orchestrator/retrieval.ts";
import { buildSystemPrompt } from "../src/persona/builder.ts";

const PERSONA = "max";

let root: string;
let dbPath: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "drawer-index-"));
  dbPath = join(root, "memory.sqlite");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("syncDrawerIndex", () => {
  test("active rows are searchable; a closed one leaves the index", async () => {
    const ix = await MemoryIndex.open(join(root, "index.sqlite"));
    const { store, close } = await openDrawerStore(dbPath);
    try {
      const keep = store.file({
        persona: PERSONA,
        kind: "lessons",
        content: "zebracorn lesson about relays",
      });
      const done = store.file({
        persona: PERSONA,
        kind: "commitments",
        content: "zebracorn commitment to renew",
      });
      expect(syncDrawerIndex(ix, store, PERSONA)).toEqual({ upserted: 2, removed: 0 });
      // Idempotent: a second pass over unchanged rows writes nothing.
      expect(syncDrawerIndex(ix, store, PERSONA)).toEqual({ upserted: 0, removed: 0 });

      const paths = ix.search("zebracorn").map((h) => h.path);
      expect(paths).toContain(drawerIndexPath("lessons", keep.id));
      expect(paths).toContain(drawerIndexPath("commitments", done.id));

      store.setStatus(done.id, "discharged");
      expect(syncDrawerIndex(ix, store, PERSONA)).toEqual({ upserted: 0, removed: 1 });
      const after = ix.search("zebracorn").map((h) => h.path);
      expect(after).toContain(drawerIndexPath("lessons", keep.id));
      expect(after).not.toContain(drawerIndexPath("commitments", done.id));
    } finally {
      close();
      ix.close();
    }
  });

  test("scale: thousands of rows sync in bulk, not one FTS scan per row (#759)", async () => {
    // The per-row version did a full FTS5 scan per active row (WHERE path = ?
    // cannot use an index on a virtual table): 146 s cold, 57 s with nothing
    // changed, on 8,535 rows. Bulk reconcile must keep both far from that.
    const N = 3000;
    const ix = await MemoryIndex.open(join(root, "index.sqlite"));
    const { store, close } = await openDrawerStore(dbPath);
    try {
      for (let i = 0; i < N; i++) {
        store.file({
          persona: PERSONA,
          kind: i % 2 ? "commitments" : "lessons",
          content: `scale entry ${i} about relay ${i * 7} and nothing else`,
        });
      }
      let t = performance.now();
      expect(syncDrawerIndex(ix, store, PERSONA)).toEqual({ upserted: N, removed: 0 });
      const cold = performance.now() - t;
      t = performance.now();
      expect(syncDrawerIndex(ix, store, PERSONA)).toEqual({ upserted: 0, removed: 0 });
      const steady = performance.now() - t;
      // Bounds sit well under the per-row version at this size (~2.3 s cold,
      // ~1.0 s steady on a dev laptop) and well over the bulk one (~0.2 s, ~7 ms).
      expect(cold).toBeLessThan(1_500);
      expect(steady).toBeLessThan(300);
      expect(ix.virtualBodies("drawers/").size).toBe(N);
    } finally {
      close();
      ix.close();
    }
  }, 30_000);

  test("a changed body is rewritten in place, never duplicated", async () => {
    const ix = await MemoryIndex.open(join(root, "index.sqlite"));
    const { store, close } = await openDrawerStore(dbPath);
    try {
      const e = store.file({ persona: PERSONA, kind: "norms", content: "yakbird norm" });
      syncDrawerIndex(ix, store, PERSONA);
      const path = drawerIndexPath("norms", e.id);
      // Simulate a stale body (an older renderer) and converge again.
      ix.upsertVirtualNote({ path, scope: "memory", title: "t", body: "stale yakbird" });
      expect(syncDrawerIndex(ix, store, PERSONA)).toEqual({ upserted: 1, removed: 0 });
      expect(ix.search("yakbird").filter((h) => h.path === path)).toHaveLength(1);
      expect(ix.virtualText(path)).toContain("yakbird norm");
    } finally {
      close();
      ix.close();
    }
  });

  test("survives a rebuild (virtual notes are carried across)", async () => {
    const ix = await MemoryIndex.open(join(root, "index.sqlite"));
    const { store, close } = await openDrawerStore(dbPath);
    try {
      store.file({ persona: PERSONA, kind: "norms", content: "quokkafish norm" });
      syncDrawerIndex(ix, store, PERSONA);
      await mkdir(join(root, "persona"), { recursive: true });
      await ix.rebuild(join(root, "persona"));
      expect(ix.search("quokkafish")).toHaveLength(1);
    } finally {
      close();
      ix.close();
    }
  });
});

describe("CLI: --discharge / --expire and search", () => {
  class Sink {
    chunks: string[] = [];
    write(t: string) {
      this.chunks.push(t);
      return true;
    }
    get text() {
      return this.chunks.join("");
    }
  }

  let restoreEnv: () => void;
  let cliDb: string;
  let indexPath: string;

  beforeEach(async () => {
    await mkdir(join(root, "personas", PERSONA, "memory"), { recursive: true });
    const saved = {
      PHANTOMBOT_CONFIG: process.env.PHANTOMBOT_CONFIG,
      PHANTOMBOT_PERSONAS_DIR: process.env.PHANTOMBOT_PERSONAS_DIR,
      XDG_DATA_HOME: process.env.XDG_DATA_HOME,
      XDG_STATE_HOME: process.env.XDG_STATE_HOME,
    };
    process.env.PHANTOMBOT_CONFIG = join(root, "config.toml");
    process.env.PHANTOMBOT_PERSONAS_DIR = join(root, "personas");
    process.env.XDG_DATA_HOME = join(root, "data");
    process.env.XDG_STATE_HOME = join(root, "state");
    await mkdir(join(root, "data", "phantombot"), { recursive: true });
    cliDb = join(root, "data", "phantombot", "memory.sqlite");
    indexPath = join(root, "cli-index.sqlite");
    restoreEnv = () => {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    };
  });

  afterEach(() => restoreEnv());

  async function fileCommitment(content: string): Promise<string> {
    const { store, close } = await openDrawerStore(cliDb);
    try {
      return store.file({ persona: PERSONA, kind: "commitments", content }).id;
    } finally {
      close();
    }
  }

  async function statusOf(id: string): Promise<string | undefined> {
    const { store, close } = await openDrawerStore(cliDb);
    try {
      return store.get(id)?.status;
    } finally {
      close();
    }
  }

  test("--discharge closes a commitment as met and drops it from the index", async () => {
    const id = await fileCommitment("renew the wombatgate domain");
    const out = new Sink();
    expect(
      await runMemoryDrawers({ persona: PERSONA, discharge: id, indexPath, out }),
    ).toBe(0);
    expect(out.text).toContain(`discharged commitment ${id}`);
    expect(await statusOf(id)).toBe("discharged");
    // Re-running the same close is a no-op success; the opposite one is refused.
    expect(
      await runMemoryDrawers({ persona: PERSONA, discharge: id, indexPath, out: new Sink() }),
    ).toBe(0);
    expect(
      await runMemoryDrawers({ persona: PERSONA, expire: id, indexPath, out: new Sink() }),
    ).toBe(1);
  });

  test("--expire closes a commitment as missed", async () => {
    const id = await fileCommitment("file the thing by friday");
    expect(
      await runMemoryDrawers({ persona: PERSONA, expire: id, indexPath, out: new Sink() }),
    ).toBe(0);
    expect(await statusOf(id)).toBe("expired");
  });

  test("an unknown id, a non-commitment id, or both flags are refused", async () => {
    const { store, close } = await openDrawerStore(cliDb);
    const lesson = store.file({ persona: PERSONA, kind: "lessons", content: "l" }).id;
    close();
    const out = new Sink();
    expect(
      await runMemoryDrawers({ persona: PERSONA, discharge: "nope", indexPath, out }),
    ).toBe(1);
    expect(
      await runMemoryDrawers({ persona: PERSONA, discharge: lesson, indexPath, out }),
    ).toBe(1);
    expect(await statusOf(lesson)).toBe("active");
    expect(
      await runMemoryDrawers({
        persona: PERSONA,
        discharge: lesson,
        expire: lesson,
        indexPath,
        out,
      }),
    ).toBe(1);
  });

  test("the text listing prints commitment ids", async () => {
    const id = await fileCommitment("call the dentist");
    const out = new Sink();
    await runMemoryDrawers({ persona: PERSONA, kind: "commitments", out });
    expect(out.text).toContain(`${id} call the dentist`);
  });

  test("search -> memory get reads a row-only drawer entry in FULL (#759)", async () => {
    const tail = "the detail past the snippet: " + "quillback ".repeat(60);
    const { store, close } = await openDrawerStore(cliDb);
    const id = store.file({
      persona: PERSONA,
      kind: "lessons",
      content: `marmotfin relay lesson. ${tail}`,
    }).id;
    close();
    const found = new Sink();
    await runMemorySearch({ query: "marmotfin", persona: PERSONA, indexPath, out: found });
    const hit = (JSON.parse(found.text).results as Array<{ path: string }>).find((h) =>
      h.path.startsWith("drawers/lessons/"),
    );
    expect(hit?.path).toBe(drawerIndexPath("lessons", id));

    const out = new Sink();
    const err = new Sink();
    expect(await runMemoryGet({ path: hit!.path, persona: PERSONA, out, err })).toBe(0);
    expect(out.text).toContain(tail.trim());
    expect(out.text).toContain("status: active");

    // Wrong kind in the path, or an unknown id, is still "not found".
    expect(
      await runMemoryGet({
        path: drawerIndexPath("norms", id),
        persona: PERSONA,
        out: new Sink(),
        err: new Sink(),
      }),
    ).toBe(1);
    expect(
      await runMemoryGet({
        path: "drawers/lessons/nope.md",
        persona: PERSONA,
        out: new Sink(),
        err: new Sink(),
      }),
    ).toBe(1);
  });

  test("readDrawerPath refuses another persona's row", async () => {
    const { store, close } = await openDrawerStore(cliDb);
    try {
      const other = store.file({ persona: "robbie", kind: "lessons", content: "x" });
      expect(
        readDrawerPath(store, PERSONA, drawerIndexPath("lessons", other.id)),
      ).toBeUndefined();
      expect(
        readDrawerPath(store, "robbie", drawerIndexPath("lessons", other.id))?.id,
      ).toBe(other.id);
    } finally {
      close();
    }
  });

  test("--limit / --offset page a drawer", async () => {
    for (let i = 0; i < 5; i++) await fileCommitment(`paged commitment ${i}`);
    const page = async (offset?: number) => {
      const out = new Sink();
      await runMemoryDrawers({
        persona: PERSONA,
        kind: "commitments",
        limit: 2,
        offset,
        json: true,
        out,
      });
      return (JSON.parse(out.text).drawers[0].entries as Array<{ id: string }>).map(
        (e) => e.id,
      );
    };
    const a = await page();
    const b = await page(2);
    const c = await page(4);
    expect(a).toHaveLength(2);
    expect(b).toHaveLength(2);
    expect(c).toHaveLength(1);
    expect(new Set([...a, ...b, ...c]).size).toBe(5);
  });

  test("memory search finds a drawer row with no file behind it", async () => {
    const { store, close } = await openDrawerStore(cliDb);
    store.file({ persona: PERSONA, kind: "lessons", content: "narwhalbyte relay lesson" });
    close();
    const out = new Sink();
    expect(
      await runMemorySearch({ query: "narwhalbyte", persona: PERSONA, indexPath, out }),
    ).toBe(0);
    const hits = JSON.parse(out.text).results as Array<{ path: string }>;
    expect(hits.some((h) => h.path.startsWith("drawers/lessons/"))).toBe(true);
  });
});

describe("drawer entries get their own places in search", () => {
  test("short entries never push out a note, and at most two are added", async () => {
    const personaDir = join(root, "persona");
    await mkdir(join(personaDir, "kb"), { recursive: true });
    await writeFile(
      join(personaDir, "kb", "boiler.md"),
      "# Boiler\n\n" + "General remarks about the house and its rooms. ".repeat(40) +
        "The boiler warranty runs until March.\n",
      "utf8",
    );
    const indexPath = join(root, "ix.sqlite");
    const { store, close } = await openDrawerStore(dbPath);
    const ix = await MemoryIndex.open(indexPath);
    try {
      for (let n = 0; n < 6; n++) {
        store.file({ persona: PERSONA, kind: "lessons", content: `boiler warranty item ${n}` });
      }
      await ix.refreshStale(personaDir);
      syncDrawerIndex(ix, store, PERSONA);
    } finally {
      ix.close();
      close();
    }
    const block = (await retrieveContext({
      query: "boiler warranty",
      personaDir,
      indexPath,
      embeddings: { provider: "none" } as never,
      settings: { enabled: true, limit: 1, maxTokens: 1500, minScore: 0 } as never,
      conversation: "cli:x",
    }))!;
    expect(block).toContain("## kb/boiler.md");
    expect(block.match(/## drawers\/lessons\//g)).toHaveLength(2);
    expect(block).toMatch(/boiler warranty item \d/);
  });
});

describe("prompt text", () => {
  test("the persona prompt explains drawer hits and closing commitments", () => {
    const p = buildSystemPrompt(
      { boot: "I am max" } as never,
      { channel: "cli", conversationId: "cli:x", timestamp: new Date() },
    );
    expect(p).toContain("the drawer entry is the current one");
    expect(p).toContain("memory drawers --discharge <id>");
    expect(p).toContain("memory get drawers/<kind>/<id>.md");
    // The rows are found by search here; no block of them rides every turn.
    expect(p).not.toContain("Standing memory");
  });

  test("the nightly closes commitments in bounded pages", () => {
    const p = buildNightlyStagePrompt(PERSONA, "2026-11-03", "distill");
    expect(p).toContain("--kind commitments --limit 50");
    expect(p).toContain("--offset 50");
  });
});
