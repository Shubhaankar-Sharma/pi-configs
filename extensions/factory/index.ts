/**
 * pi-factory: overnight bug-fix line for GitHub issue trackers.
 *
 * Durable state in SQLite (events are the truth), a watcher for every
 * factory PR, worklogs, planning stage, and answerability via /factory why.
 *
 * The extension registers tools and commands in every pi process. Session
 * wiring (sync, watcher timer, notifications) is gated on
 * PI_FACTORY=1 in session.ts: only the designated factory pi runs the line.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Store } from "./store.ts";
import { loadConfig, DB_PATH } from "./config.ts";
import { defaultGh } from "./watcher.ts";
import { registerTools } from "./tools.ts";
import { registerCommands } from "./commands.ts";
import { startFactorySession } from "./session.ts";

export default function (pi: ExtensionAPI) {
  const store = new Store(DB_PATH);
  const cfg = loadConfig();

  registerTools(pi, store);
  registerCommands(pi, store, defaultGh);

  let stop: (() => void) | null = null;

  pi.on("session_start", async (_event, ctx: ExtensionContext) => {
    const session = await startFactorySession(pi, store, cfg, ctx);
    stop = session.stop;
  });

  pi.on("session_shutdown", async () => {
    stop?.();
    stop = null;
  });
}
