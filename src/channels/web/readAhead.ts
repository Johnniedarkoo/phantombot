/**
 * Read-ahead: have the model read the web chat before its owner writes.
 *
 * llama.cpp keeps the chat's prompt in one slot. A restarted model server, an
 * edit of the persona's memory or another conversation in that slot makes the
 * next message wait while the system prompt and the chat are read again. This
 * watches for those three and reads the prompt again while nobody waits.
 */

import { log } from "../../lib/logger.ts";
import { loadPersona } from "../../persona/loader.ts";
import type { Config } from "../../config.ts";
import { launcherInferenceRoute } from "../../lib/launcherBackend.ts";

/** Unloading a large model can take a few seconds. */
const LOAD_REQUEST_MS = 10_000;

const LOADING = "loading";

/** What the reader needs of a web session. */
export interface ReadableSession {
  readonly busy: boolean;
  /** `announce`: tell the app, because its owner may be waiting for this. */
  readAhead(announce?: boolean): Promise<void>;
  /** The model is being loaded, so nothing is in its context yet. */
  loading(on: boolean): void;
  idle(): Promise<void>;
}

/**
 * llama.cpp's id of the model that chat turns use. Undefined when that is not
 * known in advance (another provider, a second model for coding, no slots).
 */
export function chatModelId(config: Config): string | undefined {
  const { primaryModel, codingModel } = config.harnesses.pi?.routing ?? {};
  return codingModel && codingModel !== primaryModel ? undefined : primaryModelId(config);
}

function primaryModelId(config: Config): string | undefined {
  const pi = config.harnesses.pi;
  return pi?.llamacppSlots ? /^llamacpp\/([^:]+)/.exec(pi.routing?.primaryModel ?? "")?.[1] : undefined;
}

type ModelList = { data?: { id?: string; status?: { value?: string } }[] } | undefined;

/**
 * Have llama.cpp load the primary model now instead of at the next message.
 * Only for when the owner just chose it: this pushes out the model in use.
 */
export async function loadPrimaryModel(
  config: Config,
  { fetchImpl = fetch, route = launcherInferenceRoute }: { fetchImpl?: typeof fetch; route?: typeof launcherInferenceRoute } = {},
): Promise<void> {
  const base = config.web?.modelStatusUrl;
  const model = primaryModelId(config);
  if (!base || !model) return;
  try {
    if ((await route()) !== "llamacpp") return;
    const ask = (path: string, init?: RequestInit) => fetchImpl(new URL(path, base), { ...init, signal: AbortSignal.timeout(LOAD_REQUEST_MS) });
    const list = (await (await ask("/models")).json()) as ModelList;
    if (list?.data?.find((m) => m.id === model)?.status?.value !== "unloaded") return;
    // Answers once the old model is gone and the new one has begun to load.
    const r = await ask("/models/load", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model }) });
    if (r.ok) log.info("model: loading the one just chosen", { model });
    else log.warn("model: could not load the one just chosen; the next message will", { model, status: r.status });
  } catch (e) {
    log.warn("model: could not load the one just chosen; the next message will", { model, error: (e as Error).message });
  }
}

/**
 * What the chat's slot (0) holds, as an opaque text that changes with every
 * request in it. Undefined when the model is not loaded or the slot is busy:
 * reading ahead must never load a model, or push out the one in use. LOADING
 * while it is being loaded.
 */
export async function chatSlot(
  getJson: (url: string) => Promise<unknown>,
  base: string,
  model: string,
): Promise<string | undefined> {
  const list = (await getJson(new URL("/models", base).href)) as ModelList;
  const status = list?.data?.find((m) => m.id === model)?.status?.value;
  if (status === "loading") return LOADING;
  if (status !== "loaded") return undefined;
  const slots = await getJson(new URL(`/slots?model=${encodeURIComponent(model)}&autoload=false`, base).href);
  const slot = Array.isArray(slots) ? slots.find((s) => s?.id === 0) : undefined;
  if (!slot || slot.is_processing) return undefined;
  return `${slot.id_task ?? "empty"}:${slot.n_prompt_tokens ?? 0}`;
}

export interface ReadAheadInput {
  /** See chatSlot. */
  slot(): Promise<string | undefined>;
  /** Identity of the persona files in the system prompt. */
  persona(): Promise<string>;
  /** Pause between looks at a slot that is still busy (tests). */
  settleMs?: number;
}

export function personaStamp(agentDir: string): Promise<string> {
  return loadPersona(agentDir).then((p) => String(Bun.hash(JSON.stringify(p))));
}

export class ReadAhead {
  /** The session that chatted last; its prompt is the one in the slot. */
  private session: ReadableSession | undefined;
  /** Slot and persona after the last turn or read-ahead. */
  private known: string | undefined;
  private unsettled: string | undefined;
  private working = false;
  /** Nothing has been read since this started, or since the model was loaded. */
  private fresh = true;
  /** Look again soon: the model is being loaded. */
  loading = false;

  constructor(private readonly input: ReadAheadInput, session?: ReadableSession) {
    this.session = session;
  }

  /** Call when a turn starts: remembers what it leaves behind. */
  async turn(session: ReadableSession): Promise<void> {
    this.session = session;
    await this.remember(() => session.idle());
  }

  /** Call every few seconds. */
  async tick(): Promise<void> {
    const session = this.session;
    if (!session || session.busy || this.working) return;
    this.working = true;
    try {
      const slot = await this.input.slot();
      this.loading = slot === LOADING;
      session.loading(this.loading);
      if (this.loading) this.fresh = true;
      if (slot === undefined || this.loading) return;
      const state = `${slot} ${await this.input.persona()}`;
      if (state === this.known) return;
      // Memory is often edited several times in a row: wait until it is quiet.
      if (this.known !== undefined && state !== this.unsettled) {
        this.unsettled = state;
        return;
      }
      if (session.busy) return;
      const startedAt = Date.now();
      const announce = this.fresh;
      this.fresh = false;
      await this.remember(() => session.readAhead(announce));
      log.info("web: read ahead", { ms: Date.now() - startedAt, interrupted: session.busy });
    } finally {
      this.working = false;
    }
  }

  /** The persona as it was BEFORE the work: an edit made meanwhile is news. */
  private async remember(work: () => Promise<void>): Promise<void> {
    const persona = await this.input.persona();
    await work();
    // The server takes a moment to let go of a cancelled request. Without a
    // slot to compare with, the next check would read everything once more.
    let slot = await this.input.slot();
    for (let i = 0; (slot === undefined || slot === LOADING) && i < 10; i++) {
      await Bun.sleep(this.input.settleMs ?? 500);
      slot = await this.input.slot();
    }
    this.known = `${slot} ${persona}`;
    this.unsettled = undefined;
  }
}
