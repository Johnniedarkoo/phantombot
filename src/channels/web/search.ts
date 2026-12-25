/**
 * Search in the owner's own conversations with the persona: this web chat and,
 * when one person uses both, their private Telegram chat. Also reads the
 * messages around a result. A personal history is a few thousand messages, so
 * every search reads them all: no index to keep, and accents do not matter.
 */

import type { Config } from "../../config.ts";
import type { MemoryStore, Turn } from "../../memory/store.ts";
import { DICTATED_NOTE, SPOKEN_NOTE, webConversationKey } from "./session.ts";

export type ChatSource = "web" | "telegram";
export interface SearchResult {
  id: number;
  chat: ChatSource;
  role: "user" | "assistant";
  at: number;
  snippet: string;
}
export interface ChatPage {
  messages: { id: number; role: "user" | "assistant"; text: string; at: number }[];
  older: boolean;
  newer: boolean;
}

export const MAX_QUERY_CHARS = 200;
const PAGE = 30;
const SNIPPET_CHARS = 150;

/** The conversations one login may search. */
export function searchableChats(
  config: Config,
  persona: string,
  login: string,
  allowedLogins: readonly string[],
): Partial<Record<ChatSource, string>> {
  const telegram = config.channels?.telegramPersonas?.[persona] ?? config.channels?.telegram;
  // Only when it is certain that both chats are the same person's.
  const one = allowedLogins.length === 1 && telegram?.allowedUserIds.length === 1;
  return {
    web: webConversationKey(login),
    ...(one ? { telegram: `telegram:${telegram.allowedUserIds[0]}` } : {}),
  };
}

/** Lower case without accents. Every character keeps its place, so an index fits the original. */
export function fold(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    out += c < "\x80" ? c.toLowerCase() : c.normalize("NFD")[0]!.toLowerCase()[0]!;
  }
  return out;
}

/** A message without the notes the channels add for the model. */
function said(text: string): string {
  return text
    .replace(/^\[attached: .+\]$/gm, "")
    .replaceAll(DICTATED_NOTE, "")
    .replaceAll(SPOKEN_NOTE, "");
}

function plain(text: string): string {
  return text
    .replace(/^\s*(?:```.*|#{1,6} |> ?|[-*+] )/gm, "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\*\*|__|`/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function snippetOf(text: string, words: readonly string[]): string {
  let shown = plain(text);
  let at = fold(shown).indexOf(words[0]!);
  // Found in what is left out, such as the address of a link.
  if (at < 0) {
    shown = text.replace(/\s+/g, " ").trim();
    at = Math.max(0, fold(shown).indexOf(words[0]!));
  }
  let start = Math.max(0, at - 40);
  if (start > 0) start = shown.indexOf(" ", start) + 1 || start;
  if (start > at) start = at;
  const end = start + SNIPPET_CHARS;
  return (start > 0 ? "…" : "") + shown.slice(start, end).trim() + (end < shown.length ? "…" : "");
}

async function turnsOf(memory: MemoryStore, persona: string, conversation: string): Promise<Turn[]> {
  const turns = await memory.turnsAfterId(persona, conversation, 0, 1_000_000);
  return turns.filter((t) => t.embeddable);
}

/** Messages with every word of the query, newest first. `before` continues after a result's id. */
export async function searchChats(
  memory: MemoryStore,
  persona: string,
  chats: Partial<Record<ChatSource, string>>,
  query: string,
  before = Infinity,
): Promise<{ results: SearchResult[]; more: boolean }> {
  const words = fold(query.slice(0, MAX_QUERY_CHARS)).split(/\s+/).filter(Boolean);
  if (!words.length) return { results: [], more: false };
  const found: SearchResult[] = [];
  const notified = new Set<string>();
  for (const chat of ["web", "telegram"] as const) {
    const conversation = chats[chat];
    if (!conversation) continue;
    for (const t of await turnsOf(memory, persona, conversation)) {
      const text = said(t.text);
      const folded = fold(text);
      if (!words.every((w) => folded.includes(w))) continue;
      // A notification goes to both chats: show it once.
      if (t.origin === "notification") {
        if (notified.has(t.text) && chat === "telegram") continue;
        notified.add(t.text);
      }
      if (t.id < before) found.push({ id: t.id, chat, role: t.role, at: t.createdAt.getTime(), snippet: snippetOf(text, words) });
    }
  }
  found.sort((a, b) => b.id - a.id);
  return { results: found.slice(0, PAGE), more: found.length > PAGE };
}

/** Messages around a result, or the page before or after an id. */
export async function readChat(
  memory: MemoryStore,
  persona: string,
  conversation: string,
  place: { around: number } | { before: number } | { after: number },
): Promise<ChatPage> {
  const turns = await turnsOf(memory, persona, conversation);
  const id = "around" in place ? place.around : "before" in place ? place.before : place.after;
  let at = turns.findIndex((t) => t.id >= id);
  if (at < 0) at = turns.length;
  let from: number, to: number;
  if ("around" in place) [from, to] = [at - PAGE / 2, at + PAGE / 2 + 1];
  else if ("before" in place) [from, to] = [at - PAGE, at];
  else {
    from = turns[at]?.id === id ? at + 1 : at;
    to = from + PAGE;
  }
  from = Math.max(0, from);
  return {
    messages: turns.slice(from, to).map((t) => ({ id: t.id, role: t.role, text: t.text, at: t.createdAt.getTime() })),
    older: from > 0,
    newer: to < turns.length,
  };
}
