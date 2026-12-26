/**
 * What the persona has stored about its owner, for the app's memory page: read
 * it, correct it, make the persona forget it, and see what it had at hand for a
 * reply. Covers the facts taken from chats (`durable_facts`) and the notes filed
 * in the drawers (`drawer_entries`).
 *
 * Forgetting is undoable: a drawer entry changes status, and a fact moves to
 * `forgotten_facts`, which also keeps it from being learned again from messages
 * that were already there. The chat, the journal and backups are left alone.
 */

import type { Database } from "bun:sqlite";
import { type Config, memoryIndexPath } from "../../config.ts";
import { sha256 } from "../../lib/embedJob.ts";
import { embeddingSpaceForConfig } from "../../lib/embeddingSpace.ts";
import { log } from "../../lib/logger.ts";
import { cosineSimilarity, MemoryIndex } from "../../lib/memoryIndex.ts";
import { drawerIndexPath, syncDrawerIndex } from "../../memory/drawerIndex.ts";
import { type DrawerEntry, type DrawerKind, type DrawerStore } from "../../memory/drawers.ts";
import { openDrawerStore } from "../../memory/drawerSync.ts";
import { type MemoryStore, normalizeFact } from "../../memory/store.ts";
import { syncFactEmbeddings } from "../../orchestrator/factRelevance.ts";
import { type ChatSource, fold, MAX_QUERY_CHARS } from "./search.ts";

/** `chats`: facts from the owner's own words. `unconfirmed`: the persona's, or a third party's. */
export type MemoryGroup = DrawerKind | "chats" | "unconfirmed";
export interface MemoryItem {
  /** `f<id>` for a fact, `n<id>` for a note. */
  ref: string;
  group: MemoryGroup;
  text: string;
  at: number;
  /** The message it came from, when the owner can open it. */
  message?: { chat: ChatSource; id: number };
  /** The journal day it was filed from (YYYY-MM-DD). */
  day?: string;
  /** Written or corrected by the owner on the memory page. */
  own?: true;
}
export type MemoryAction = "forget" | "restore" | "correct" | "confirm";
export type Chats = Partial<Record<ChatSource, string>>;

export const MAX_FACT_CHARS = 1000;
const PAGE = 50;
const SIMILAR = 0.88;
const OWN = "owner";

interface FactRow {
  id: number;
  conversation: string;
  fact: string;
  confidence: number;
  source: string;
  source_turn_id: number | null;
  created_at: string;
  last_seen_at: string;
}

export interface OwnerMemoryOptions {
  config: Config;
  persona: string;
  memory: MemoryStore;
  indexPath?: string;
  fetchImpl?: typeof fetch;
}

export class OwnerMemory {
  constructor(private readonly opts: OwnerMemoryOptions) {}

  private async open<T>(use: (db: Database, notes: DrawerStore) => T): Promise<T> {
    const { store, db, close } = await openDrawerStore(this.opts.config.memoryDbPath);
    try {
      return use(db, store);
    } finally {
      close();
    }
  }

  private factItem(f: FactRow, chats: Chats): MemoryItem {
    const chat = (["web", "telegram"] as const).find((c) => chats[c] === f.conversation);
    return {
      ref: `f${f.id}`,
      group: f.source === "principal" || f.source === "self" ? "chats" : "unconfirmed",
      text: f.fact,
      at: Date.parse(f.created_at),
      ...(f.source_turn_id === null ? { own: true as const } : chat ? { message: { chat, id: f.source_turn_id } } : {}),
    };
  }

  private noteItem(e: DrawerEntry): MemoryItem {
    const day = /^memory\/(\d{4}-\d\d-\d\d)\.md$/.exec(e.origin ?? "")?.[1];
    return {
      ref: `n${e.id}`,
      group: e.kind,
      text: e.content,
      at: e.assertedAt.getTime(),
      ...(day ? { day } : {}),
      ...(e.origin === OWN ? { own: true as const } : {}),
    };
  }

  private all(db: Database, notes: DrawerStore, chats: Chats): MemoryItem[] {
    const facts = db.query("SELECT * FROM durable_facts WHERE persona = ?").all(this.opts.persona) as FactRow[];
    return [
      ...facts.map((f) => this.factItem(f, chats)),
      ...notes.list(this.opts.persona).filter((e) => e.status === "active").map((e) => this.noteItem(e)),
    ].sort((a, b) => b.at - a.at || (a.ref < b.ref ? 1 : -1));
  }

  /** Items with every word of the query, newest first. Unconfirmed ones only when asked for. */
  async list(ask: { query?: string; group?: string; offset?: number }, chats: Chats) {
    const words = fold((ask.query ?? "").slice(0, MAX_QUERY_CHARS)).split(/\s+/).filter(Boolean);
    const items = (await this.open((db, notes) => this.all(db, notes, chats))).filter((i) => {
      const text = fold(i.text);
      return words.every((w) => text.includes(w));
    });
    const counts: Partial<Record<MemoryGroup, number>> = {};
    for (const i of items) counts[i.group] = (counts[i.group] ?? 0) + 1;
    const shown = items.filter((i) => (ask.group ? i.group === ask.group : i.group !== "unconfirmed"));
    const from = Math.max(0, Math.floor(ask.offset ?? 0));
    return { items: shown.slice(from, from + PAGE), more: shown.length > from + PAGE, counts };
  }

  /** Items that say nearly the same: forgetting one of them would change little. */
  async similar(ref: string, chats: Chats): Promise<MemoryItem[]> {
    const space = this.opts.config.embeddings && embeddingSpaceForConfig(this.opts.config.embeddings);
    if (!space) return [];
    const items = await this.open((db, notes) => this.all(db, notes, chats));
    const ix = await MemoryIndex.open(this.indexPath);
    try {
      const facts = ix.factEmbeddings(space);
      const notes = new Map(ix.allEmbeddings(space).filter((e) => e.chunkIdx === 0).map((e) => [e.path, e.vec]));
      const vectorOf = (i: MemoryItem) =>
        i.ref[0] === "f" ? facts.get(sha256(i.text)) : notes.get(drawerIndexPath(i.group as DrawerKind, i.ref.slice(1)));
      const one = items.find((i) => i.ref === ref);
      const vec = one && vectorOf(one);
      if (!vec) return [];
      return items
        .flatMap((item) => {
          const other = item.ref === ref ? undefined : vectorOf(item);
          const score = other?.length === vec.length ? cosineSimilarity(vec, other) : 0;
          return score >= SIMILAR ? [{ item, score }] : [];
        })
        .sort((a, b) => b.score - a.score)
        .slice(0, 5)
        .map((s) => s.item);
    } finally {
      ix.close();
    }
  }

  /** Remember what the persona had at hand when it wrote a reply. */
  async rememberShown(turnId: number, refs: readonly string[]): Promise<void> {
    if (refs.length === 0) return;
    await this.open((db) =>
      db
        .query("INSERT OR REPLACE INTO turn_facts (persona, turn_id, refs) VALUES (?, ?, ?)")
        .run(this.opts.persona, turnId, JSON.stringify(refs)),
    );
  }

  /** How many facts each of these replies had. */
  async shownCounts(turnIds: readonly number[]): Promise<Map<number, number>> {
    if (turnIds.length === 0) return new Map();
    const rows = await this.open(
      (db) =>
        db
          .query("SELECT turn_id, refs FROM turn_facts WHERE persona = ? AND turn_id BETWEEN ? AND ?")
          .all(this.opts.persona, Math.min(...turnIds), Math.max(...turnIds)) as { turn_id: number; refs: string }[],
    );
    return new Map(rows.map((r) => [r.turn_id, (JSON.parse(r.refs) as string[]).length]));
  }

  /** The facts one reply had that still exist, in the order they were chosen. `gone`: the others. */
  async shown(turnId: number, chats: Chats): Promise<{ items: MemoryItem[]; gone: number }> {
    return this.open((db, notes) => {
      const row = db
        .query("SELECT refs FROM turn_facts WHERE persona = ? AND turn_id = ?")
        .get(this.opts.persona, turnId) as { refs: string } | null;
      const refs = row ? (JSON.parse(row.refs) as string[]) : [];
      const by = new Map(this.all(db, notes, chats).map((i) => [i.ref, i]));
      const items = refs.flatMap((r) => by.get(r) ?? []);
      return { items, gone: refs.length - items.length };
    });
  }

  /** Apply one change. Returns the item as it is now, null once forgotten, or undefined when it does not exist. */
  async change(ref: string, action: MemoryAction, text: string, chats: Chats): Promise<MemoryItem | null | undefined> {
    const id = ref.slice(1);
    const now = await this.open((db, notes) =>
      db.transaction(() => (ref[0] === "f" ? this.changeFact(db, Number(id), action, text) : ref[0] === "n" ? this.changeNote(db, notes, id, action, text) : undefined))
        .immediate(),
    );
    if (now === undefined) return undefined;
    await this.refresh(ref[0] === "n");
    if (now === null) return null;
    return (await this.open((db, notes) => this.all(db, notes, chats))).find((i) => i.ref === now);
  }

  private changeFact(db: Database, id: number, action: MemoryAction, text: string): string | null | undefined {
    const { persona } = this.opts;
    if (action === "restore") {
      const kept = db.query("SELECT fact_norm, row FROM forgotten_facts WHERE persona = ? AND fact_id = ?").get(persona, id) as { fact_norm: string; row: string } | null;
      if (!kept) return undefined;
      this.insertFact(db, JSON.parse(kept.row) as FactRow);
      db.query("DELETE FROM forgotten_facts WHERE persona = ? AND fact_norm = ?").run(persona, kept.fact_norm);
      return `f${id}`;
    }
    const fact = db.query("SELECT * FROM durable_facts WHERE persona = ? AND id = ?").get(persona, id) as FactRow | null;
    if (!fact) return undefined;
    if (action === "confirm") {
      db.query("UPDATE durable_facts SET source = 'principal', confidence = MAX(confidence, 0.9), last_seen_at = ? WHERE id = ?").run(new Date().toISOString(), id);
      return `f${id}`;
    }
    const norm = normalizeFact(fact.fact);
    if (action === "correct" && normalizeFact(text) === norm) {
      db.query("UPDATE durable_facts SET fact = ?, source = 'principal', confidence = 1 WHERE id = ?").run(text, id);
      return `f${id}`;
    }
    db.query(
      "INSERT OR REPLACE INTO forgotten_facts (persona, fact_norm, fact_id, after_turn_id, row, forgotten_at) " +
        "VALUES (?, ?, ?, (SELECT COALESCE(MAX(id), 0) FROM turns), ?, ?)",
    ).run(persona, norm, id, JSON.stringify(fact), new Date().toISOString());
    db.query("DELETE FROM durable_facts WHERE id = ?").run(id);
    if (action === "forget") return null;
    const at = new Date().toISOString();
    return `f${this.insertFact(db, { ...fact, id: 0, fact: text, confidence: 1, source: "principal", source_turn_id: null, created_at: at, last_seen_at: at })}`;
  }

  /** Insert, or raise the row that already says this. Returns its id. */
  private insertFact(db: Database, f: FactRow): number {
    const row = db
      .query(
        "INSERT INTO durable_facts (id, persona, conversation, fact, fact_norm, confidence, source, source_turn_id, created_at, last_seen_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (persona, fact_norm) DO UPDATE SET " +
          "confidence = MAX(confidence, excluded.confidence), source = excluded.source, last_seen_at = excluded.last_seen_at RETURNING id",
      )
      .get(f.id || null, this.opts.persona, f.conversation, f.fact, normalizeFact(f.fact), f.confidence, f.source, f.source_turn_id, f.created_at, f.last_seen_at) as { id: number };
    return row.id;
  }

  private changeNote(db: Database, notes: DrawerStore, id: string, action: MemoryAction, text: string): string | null | undefined {
    const entry = notes.get(id);
    if (!entry || entry.persona !== this.opts.persona) return undefined;
    if (action === "confirm") return `n${id}`;
    if (action !== "correct") {
      notes.setStatus(id, action === "forget" ? "superseded" : "active");
      return action === "forget" ? null : `n${id}`;
    }
    if (normalizeFact(text) === normalizeFact(entry.content)) {
      db.query("UPDATE drawer_entries SET content = ? WHERE id = ?").run(text, id);
      return `n${id}`;
    }
    const filed = notes.file({ persona: entry.persona, kind: entry.kind, content: text, weight: entry.weight, source: "principal", origin: OWN, supersedes: id });
    // The same words may have been retired before; the owner just said them again.
    if (filed.status !== "active") notes.setStatus(filed.id, "active");
    return `n${filed.id}`;
  }

  private get indexPath(): string {
    return this.opts.indexPath ?? memoryIndexPath(this.opts.persona);
  }

  /** Bring search in line now instead of at the next heartbeat. Never fails the change. */
  private async refresh(notesChanged: boolean): Promise<void> {
    if (!notesChanged) {
      await syncFactEmbeddings({ ...this.opts, indexPath: this.indexPath });
      return;
    }
    let ix: MemoryIndex | undefined;
    try {
      ix = await MemoryIndex.open(this.indexPath);
      const index = ix;
      await this.open((_db, notes) => syncDrawerIndex(index, notes, this.opts.persona));
    } catch (e) {
      log.warn("web: memory index not updated; the heartbeat will", { error: (e as Error).message });
    } finally {
      ix?.close();
    }
  }
}

/** The notes that retrieval put in the prompt, read back from the block it made. */
export function notesIn(retrieved: string | undefined): string[] {
  return [...(retrieved ?? "").matchAll(/^## drawers\/[a-z]+\/([0-9a-f]+)\.md/gm)].map((m) => `n${m[1]}`);
}
