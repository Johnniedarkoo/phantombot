/**
 * Choose durable facts by the current message.
 *
 * Ranking by confidence and recency alone always yields the same few facts:
 * showing a fact refreshes its recency, which keeps it on top. On a real
 * persona those eight held something useful for 4 of 100 messages; the eight
 * nearest to the message did for 30.
 *
 * Only facts the principal stated, or that earned first-hand trust, take part.
 * The unverified ones are twice as many and added nothing in that test.
 *
 * Vectors live in the persona's memory index, keyed by the fact's text, so a
 * fact that is retired and learned again needs no new embedding. Everything here
 * is best-effort: on any problem the caller falls back to the old ranking.
 */

import { type Config, memoryIndexPath } from "../config.ts";
import { sha256 } from "../lib/embedJob.ts";
import { resolveEmbedders } from "../lib/embedder.ts";
import { embeddingSpaceForConfig } from "../lib/embeddingSpace.ts";
import { log } from "../lib/logger.ts";
import {
  cosineSimilarity,
  MemoryIndex,
  roomAudience,
} from "../lib/memoryIndex.ts";
import type { DurableFact, MemoryStore } from "../memory/store.ts";

/** Picks up to `limit` facts for one message; undefined = use the old ranking. */
export type FactChooser = (
  facts: DurableFact[],
  limit: number,
) => Promise<DurableFact[] | undefined>;

/** Long pastes are about their opening as a rule, and embedders have a limit. */
const QUERY_CHARS = 4000;

export function isTrustedFact(f: DurableFact): boolean {
  return f.source === "principal" || f.source === "self";
}

export interface FactRelevanceOptions {
  config: Config;
  persona: string;
  /** Defaults to the persona's own index. */
  indexPath?: string;
  fetchImpl?: typeof fetch;
}

/**
 * The chooser for one message, or undefined when facts cannot or must not be
 * chosen by it: no embedder, or a room with other people in it. There, a guest
 * could otherwise fish for a private fact by asking about its subject.
 */
export function makeFactChooser(
  opts: FactRelevanceOptions & {
    conversation: string;
    query: string;
    signal?: AbortSignal;
  },
): FactChooser | undefined {
  const { config } = opts;
  const query = opts.query.trim().slice(0, QUERY_CHARS);
  if (!query || !config.embeddings) return undefined;
  if (roomAudience(opts.conversation) !== "private") return undefined;
  const embed = resolveEmbedders(config.embeddings, {
    fetchImpl: opts.fetchImpl,
  }).query;
  const space = embeddingSpaceForConfig(config.embeddings);
  if (!embed || !space) return undefined;

  return async (facts, limit) => {
    let ix: MemoryIndex | undefined;
    try {
      ix = await MemoryIndex.open(
        opts.indexPath ?? memoryIndexPath(opts.persona),
      );
      const vectors = ix.factEmbeddings(space);
      const known = facts.flatMap((fact) => {
        const vec = vectors.get(sha256(fact.fact));
        return vec ? [{ fact, vec }] : [];
      });
      if (known.length === 0) return undefined;
      const r = await embed(query, opts.signal);
      if (!r.ok) {
        log.warn("durable-facts: query embed failed; using the old ranking", {
          error: r.error,
        });
        return undefined;
      }
      return known
        .filter((k) => k.vec.length === r.values.length)
        .map((k) => ({
          fact: k.fact,
          score: cosineSimilarity(r.values, k.vec),
        }))
        .sort((a, b) => b.score - a.score)
        .slice(0, limit)
        .map((k) => k.fact);
    } catch (e) {
      log.warn("durable-facts: choosing by message failed", {
        error: (e as Error).message,
      });
      return undefined;
    } finally {
      ix?.close();
    }
  };
}

export interface SyncFactEmbeddingsResult {
  embedded: number;
  failed: number;
  removed: number;
}

/** One pass per persona at a time; the first one embeds every stored fact. */
const running = new Set<string>();

/**
 * Embed trusted facts that have no vector yet and drop vectors of facts that
 * are gone. Never throws. Stops at the first failure: the embedder is down, and
 * the next pass picks up where this one stopped.
 */
export async function syncFactEmbeddings(
  opts: FactRelevanceOptions & { memory: MemoryStore },
): Promise<SyncFactEmbeddingsResult> {
  const result: SyncFactEmbeddingsResult = {
    embedded: 0,
    failed: 0,
    removed: 0,
  };
  const { config, persona } = opts;
  if (!config.durableFacts?.enabled || !config.embeddings) return result;
  const embed = resolveEmbedders(config.embeddings, {
    fetchImpl: opts.fetchImpl,
  }).document;
  const space = embeddingSpaceForConfig(config.embeddings);
  if (!embed || !space || running.has(persona)) return result;
  running.add(persona);
  let ix: MemoryIndex | undefined;
  try {
    const facts = (
      await opts.memory.topDurableFacts(persona, {
        limit: Number.MAX_SAFE_INTEGER,
      })
    ).filter(isTrustedFact);
    ix = await MemoryIndex.open(opts.indexPath ?? memoryIndexPath(persona));
    const have = ix.factEmbeddingShas(space);
    const want = new Map(facts.map((f) => [sha256(f.fact), f.fact]));
    for (const [sha, text] of want) {
      if (have.has(sha)) continue;
      const r = await embed(text);
      if (!r.ok) {
        result.failed++;
        log.warn("durable-facts: embedding a fact failed; will retry", {
          persona,
          error: r.error,
        });
        break;
      }
      ix.upsertFactEmbedding(sha, r.values, space);
      result.embedded++;
    }
    for (const sha of have) {
      if (!want.has(sha)) {
        ix.deleteFactEmbedding(sha);
        result.removed++;
      }
    }
    if (result.embedded + result.removed > 0)
      log.info("durable-facts: updated vectors", { persona, ...result });
  } catch (e) {
    log.warn("durable-facts: updating vectors failed", {
      persona,
      error: (e as Error).message,
    });
  } finally {
    ix?.close();
    running.delete(persona);
  }
  return result;
}
