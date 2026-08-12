/**
 * Session wiring for the factory pi. The extension is a no-op outside the
 * designated factory process: PI_FACTORY=1 gates startup sync, the watcher
 * timer, and notifications. Tools and commands register regardless, so
 * read-only use works anywhere and /factory sweep always runs. There is no
 * statusline footer: the TUI (/factory) and Linear are the surfaces.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Store } from "./store.ts";
import type { FactoryConfig } from "./config.ts";
import { Watcher, defaultGh, buildNotifier } from "./watcher.ts";
import { syncFromGitHub } from "./sync.ts";
import { pollCursorRuns, pollLocalRuns, drainCancelMarkers } from "./runwatch.ts";
import { syncLinear, syncFromLinear } from "./linear.ts";
import { isFactoryEnabled } from "./enable.ts";

/**
 * Wires one session. Returns a stop function for session_shutdown plus a
 * polling flag (true only when the watcher timer started). When PI_FACTORY
 * is not "1" this is a no-op. The isFactoryEnabled store toggle layers under
 * this gate: the line runs only in the factory pi with the toggle on.
 */
export async function startFactorySession(
  pi: ExtensionAPI,
  store: Store,
  cfg: FactoryConfig,
  ctx: ExtensionContext,
): Promise<{ stop: () => void; polling: boolean }> {
  if (process.env.PI_FACTORY !== "1") return { stop: () => {}, polling: false };

  // Startup guards: the factory pi must be told loudly, once, what is missing.
  if (!process.env.CURSOR_API_KEY) {
    const warning = "FACTORY: CURSOR_API_KEY missing. Cursor dispatch will throw. Local executor is record-only.";
    if (ctx.hasUI) ctx.ui.notify(warning, "error");
    // sendUserMessage always triggers a turn; steer interrupts a running one.
    // triggerTurn is not part of its contract (only sendCustomMessage reads it).
    pi.sendUserMessage(warning, { deliverAs: "steer" });
  }
  if (!process.env.LINEAR_API_KEY && ctx.hasUI) {
    ctx.ui.notify("FACTORY: LINEAR_API_KEY missing. Linear sync is off.", "warning");
  }

  const watcher = new Watcher(store, defaultGh, cfg);
  if (cfg.repo) {
    try {
      await syncFromGitHub(store, cfg, defaultGh);
    } catch {
      // sync failures must not block session start
    }
  }
  const notify = buildNotifier(pi, ctx);
  const poll = async () => {
    try {
      await drainCancelMarkers(store);
      // Default ON: the toggle only stops the line after an explicit off.
      if (isFactoryEnabled(store)) {
        const events = await watcher.poll(notify);
        await pollCursorRuns(store, undefined, notify);
        await pollLocalRuns(store, undefined, notify);
        // Read-back first: approvals the user lands in Linear take effect
        // in this same poll.
        const readBack = await syncFromLinear(store);
        // One Linear sync per poll, after detected transitions or approvals.
        if (events.length > 0 || (readBack !== null && readBack.approved.length > 0)) {
          await syncLinear(store, cfg);
        }
      }
    } catch {
      // gh, disk, or store failures must never reach the session loop
    }
  };
  // One watcher per machine: headless subagent sessions register the tools
  // but never start a poll loop.
  if (!ctx.hasUI) return { stop: () => {}, polling: false };
  const timer = setInterval(() => void poll(), cfg.pollSeconds * 1000);
  return { stop: () => clearInterval(timer), polling: true };
}
