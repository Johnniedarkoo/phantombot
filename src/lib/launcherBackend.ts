/**
 * Server Launcher backend ownership, as PhantomBot follows it. The opt-in file
 * `<data>/phantombot/launcher-backend.txt` names Launcher's ownership journal.
 * No file or no journal means llama.cpp; a ready journal with a live controller
 * and a loaded Basalt model means Basalt; anything else is a transition.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { xdgDataHome } from "../config.ts";

export type LauncherRoute = "llamacpp" | "basalt" | "deferred";

export async function launcherInferenceRoute(): Promise<"llamacpp" | "basalt" | "deferred"> {
  const config = await readFile(join(xdgDataHome(), "phantombot", "launcher-backend.txt"), "utf8")
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
  if (config === undefined) return "llamacpp";
  try {
    const raw = await readFile(config.trim(), "utf8");
    const state = JSON.parse(raw);
    if (state.phase !== "ready" || !Number.isSafeInteger(state.controller_pid) || state.controller_pid <= 0) {
      return "deferred";
    }
    try {
      process.kill(state.controller_pid, 0);
    } catch (error) {
      // EPERM: the controller exists but denies signal access (e.g. started by Launcher).
      if ((error as NodeJS.ErrnoException).code !== "EPERM") return "deferred";
    }
    const response = await fetch("http://127.0.0.1:18753/health", { signal: AbortSignal.timeout(1500) });
    if (!response.ok) return "deferred";
    const health = await response.json() as { loaded?: boolean; model?: string; max_context?: number };
    return health.loaded && health.model === "ista-dflash2" && health.max_context === 262144 ? "basalt" : "deferred";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "llamacpp" : "deferred";
  }
}
