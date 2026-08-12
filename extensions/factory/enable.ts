/**
 * The factory enable toggle. State is an event on entity factory/factory,
 * so /factory why can explain when the line was stopped and by whom.
 * Default is ON: no enable event means the factory runs, which keeps
 * existing sessions unchanged.
 */

import { Store } from "./store.ts";
import { loadConfig, type FactoryConfig } from "./config.ts";
import { syncFromGitHub, type GhRunner, type SyncResult } from "./sync.ts";
import { defaultGh } from "./watcher.ts";

const ENTITY = "factory";

/** True unless the latest enable event says off. Default ON. */
export function isFactoryEnabled(store: Store): boolean {
  const row = store.latestEvent(ENTITY, ENTITY, "state_changed");
  if (!row?.payload) return true;
  try {
    const payload = JSON.parse(row.payload) as { enabled?: boolean };
    return payload.enabled !== false;
  } catch {
    return true;
  }
}

/**
 * Sets the toggle and records it. Switching on syncs from GitHub immediately
 * and returns the sync counts. Switching off returns null. A missing repo in
 * the config syncs nothing and returns zero counts.
 */
export async function setFactoryEnabled(
  store: Store,
  on: boolean,
  opts?: { gh?: GhRunner; cfg?: FactoryConfig },
): Promise<SyncResult | null> {
  store.appendEvent({
    entityKind: ENTITY,
    entityId: ENTITY,
    kind: "state_changed",
    actor: "user",
    payload: { enabled: on },
  });
  if (!on) return null;
  const cfg = opts?.cfg ?? loadConfig();
  if (!cfg.repo) return { issues: 0, prs: 0, linked: 0 };
  return await syncFromGitHub(store, cfg, opts?.gh ?? defaultGh);
}
