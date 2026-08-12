/**
 * Cursor cloud run tracking. Mirrors the subagents fleet watcher: the store
 * holds one dispatched event per run, and this module polls the Cursor cloud
 * API for status changes, landing state_changed and reported events.
 *
 * The SDK sits behind the CursorCloud seam (same pattern as the watcher's
 * GhRunner). Tests inject a fake. The default implementation imports
 * @cursor/sdk lazily, so a missing package or key never breaks extension
 * load.
 *
 * The cloud API requires the agent id for getRun/cancel. Dispatched events
 * carry it in payload.agentId (recorded by factory_dispatch). Runs without
 * one are skipped: they cannot be fetched.
 */

import { entityId, Store, type EventRow } from "./store.ts";
import { asyncRunRoots, findAsyncRunDir, latestOutputTail } from "./executor.ts";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface CursorRunSnapshot {
  status: string;
  result?: string;
  prUrl?: string;
  usage?: unknown;
  /** Raw cloud status (RUNNING, FINISHED, ...) when fetched over the REST API. */
  cursorStatus?: string;
}

/** Injectable seam over the Cursor cloud API. Never throws on import. */
export interface CursorCloud {
  fetch(runId: string, agentId: string): Promise<CursorRunSnapshot>;
  cancel(runId: string, agentId: string): Promise<void>;
}

const RESULT_CAP = 1000;
const TERMINAL = new Set(["finished", "error", "cancelled", "failed"]);

/**
 * Fetches one agent through the Cursor REST API. Maps the raw cloud status
 * onto the snapshot states: FINISHED -> finished, ERROR/EXPIRED -> failed,
 * anything else -> running. The raw status rides along for the TUI.
 * Throws on HTTP or network failure; the caller swallows per run.
 */
/** Maps a raw cloud status: FINISHED -> finished, ERROR/EXPIRED -> failed, else running. */
export function mapCloudStatus(raw: string): string {
  return raw === "FINISHED" ? "finished" : raw === "ERROR" || raw === "EXPIRED" ? "failed" : "running";
}

async function fetchCloudStatus(agentId: string, apiKey: string): Promise<CursorRunSnapshot> {
  const res = await fetch(`https://api.cursor.com/v0/agents/${agentId}`, {
    headers: { Authorization: `Basic ${Buffer.from(`${apiKey}:`).toString("base64")}` },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`cursor api returned ${res.status}`);
  const body = (await res.json()) as { status?: string; summary?: string };
  const raw = typeof body.status === "string" ? body.status : "";
  return { status: mapCloudStatus(raw), result: body.summary, cursorStatus: raw };
}

/** One cloud agent from the list endpoint. Fields beyond id are best-effort. */
export interface CloudAgent {
  id: string;
  name?: string;
  status?: string;
  summary?: string;
  source?: { repository?: string; ref?: string };
  target?: { branchName?: string; prUrl?: string };
}

/** Lists every cloud agent. One call. Returns null on any failure. */
export async function listCloudAgents(apiKey: string): Promise<CloudAgent[] | null> {
  try {
    const res = await fetch("https://api.cursor.com/v0/agents", {
      headers: { Authorization: `Basic ${Buffer.from(`${apiKey}:`).toString("base64")}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { agents?: CloudAgent[] };
    return Array.isArray(body.agents) ? body.agents : null;
  } catch {
    return null;
  }
}

/** Live seam over @cursor/sdk. The import is lazy and failures surface per call. */
export const defaultCursorCloud: CursorCloud = {
  async fetch(runId, agentId) {
    const { Agent } = await import("@cursor/sdk");
    const run = await Agent.getRun(runId, {
      runtime: "cloud",
      agentId,
      apiKey: process.env.CURSOR_API_KEY,
    });
    return {
      status: run.status,
      result: run.result,
      prUrl: run.git?.branches.find((b) => b.prUrl)?.prUrl,
      usage: run.usage,
    };
  },
  async cancel(runId, agentId) {
    const { Agent } = await import("@cursor/sdk");
    await Agent.cancelRun(runId, {
      runtime: "cloud",
      agentId,
      apiKey: process.env.CURSOR_API_KEY,
    });
  },
};

interface OpenRun {
  runId: string;
  agentId: string;
  entityKind: string;
  entityId: string;
}

function payloadOf(row: EventRow): Record<string, unknown> {
  if (!row.payload) return {};
  try {
    return JSON.parse(row.payload) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/** Dispatched cursor runs with no terminal event tied to their run id. */
function openCursorRuns(store: Store): OpenRun[] {
  const rows = store.db
    .prepare("SELECT * FROM events WHERE kind = 'dispatched' ORDER BY ts, id")
    .all() as unknown as EventRow[];
  const runs: OpenRun[] = [];
  for (const row of rows) {
    const p = payloadOf(row);
    if (p.backend !== "cursor") continue;
    if (typeof p.runId !== "string" || typeof p.agentId !== "string") continue;
    const terminal = store.db
      .prepare(
        `SELECT 1 FROM events
         WHERE json_extract(payload, '$.runId') = ?
           AND (kind = 'reported'
             OR (kind = 'state_changed' AND json_extract(payload, '$.status') IN ('finished', 'error', 'cancelled', 'failed')))
         LIMIT 1`,
      )
      .get(p.runId);
    if (terminal) continue;
    runs.push({ runId: p.runId, agentId: p.agentId, entityKind: row.entity_kind, entityId: row.entity_id });
  }
  return runs;
}

/** Last polled status for a run, or null when never polled. */
function lastStatus(store: Store, runId: string): string | null {
  const row = store.db
    .prepare(
      `SELECT payload FROM events
       WHERE kind = 'state_changed' AND json_extract(payload, '$.runId') = ?
       ORDER BY ts DESC, id DESC LIMIT 1`,
    )
    .get(runId) as { payload: string | null } | undefined;
  if (!row?.payload) return null;
  const status = payloadOf({ payload: row.payload } as EventRow).status;
  return typeof status === "string" ? status : null;
}

/**
 * Polls every open cursor run once. With CURSOR_API_KEY set the status comes
 * from the Cursor REST API and the raw cloud status lands in the payload as
 * cursorStatus; without a key the injected cloud seam is the fallback. A
 * changed status lands a state_changed event with {runId, status, prUrl?,
 * usage?}. A terminal status additionally lands a reported event with the
 * result excerpt and prUrl. No-change polls land nothing. Per-run failures
 * are swallowed; the run is retried next poll. When notify is given it
 * fires once per landed transition, showing the raw cursorStatus when known.
 */
export async function pollCursorRuns(
  store: Store,
  cloud: CursorCloud = defaultCursorCloud,
  notify?: (message: string, level: "info" | "action") => void,
): Promise<void> {
  const apiKey = process.env.CURSOR_API_KEY;
  for (const run of openCursorRuns(store)) {
    let snap: CursorRunSnapshot;
    try {
      snap = apiKey ? await fetchCloudStatus(run.agentId, apiKey) : await cloud.fetch(run.runId, run.agentId);
    } catch {
      continue;
    }
    const prev = lastStatus(store, run.runId);
    if (!snap.status || prev === snap.status) continue;

    const base = {
      entityKind: run.entityKind,
      entityId: run.entityId,
      actor: "runwatch",
      runId: run.runId,
    };
    store.appendEvent({
      ...base,
      kind: "state_changed",
      payload: { runId: run.runId, status: snap.status, cursorStatus: snap.cursorStatus, prUrl: snap.prUrl, usage: snap.usage },
    });
    notify?.(
      `FACTORY cursor run ${run.runId}: ${prev ?? "dispatched"} -> ${snap.status}` +
        (snap.cursorStatus ? ` (${snap.cursorStatus})` : ""),
      "info",
    );
    if (TERMINAL.has(snap.status)) {
      const result = snap.result;
      store.appendEvent({
        ...base,
        kind: "reported",
        payload: {
          runId: run.runId,
          status: snap.status,
          summary: result && result.length > RESULT_CAP ? `${result.slice(0, RESULT_CAP)}…` : result,
          prUrl: snap.prUrl,
        },
      });
    }
  }

  // Discovery: one list call registers factory agents dispatched outside the
  // extension. Deduped by agent id, so reruns are free.
  if (apiKey) {
    const agents = await listCloudAgents(apiKey);
    if (agents) discoverCloudRuns(store, agents);
  }
}

/** Links a cloud agent to a tracked PR (branch match or name) or issue (branch slug). */
function factoryLink(store: Store, agent: CloudAgent): { kind: string; id: string } | null {
  const branch = agent.target?.branchName ?? agent.source?.ref ?? "";
  if (branch.startsWith("factory/")) {
    const pr = store.listPrs().find((p) => p.branch === branch);
    if (pr) return { kind: "pr", id: entityId("pr", pr.number) };
    const m = /^factory\/[a-z0-9]+-(\d+)/.exec(branch);
    if (m) return { kind: "issue", id: entityId("issue", Number(m[1])) };
    return null;
  }
  const prNumbers = new Set(store.listPrs().map((p) => p.number));
  for (const m of (agent.name ?? "").matchAll(/\b(\d{4,})\b/g)) {
    if (prNumbers.has(Number(m[1]))) return { kind: "pr", id: entityId("pr", Number(m[1])) };
  }
  return null;
}

/**
 * Registers factory cloud agents the store has not seen, with their current
 * status. Deduped by agent id. Returns the number newly registered.
 */
export function discoverCloudRuns(store: Store, agents: CloudAgent[]): number {
  const known = new Set(
    (store.db.prepare("SELECT payload FROM events WHERE kind = 'dispatched'").all() as unknown as EventRow[])
      .map((row) => payloadOf(row).agentId)
      .filter((id): id is string => typeof id === "string"),
  );
  let registered = 0;
  for (const agent of agents) {
    if (!agent.id || known.has(agent.id)) continue;
    const link = factoryLink(store, agent);
    if (!link) continue;
    const raw = typeof agent.status === "string" ? agent.status : "";
    const status = mapCloudStatus(raw);
    const base = { entityKind: link.kind, entityId: link.id, actor: "runwatch", runId: agent.id };
    store.appendEvent({
      ...base,
      kind: "dispatched",
      payload: { backend: "cursor", runId: agent.id, agentId: agent.id, role: "worker", model: "cursor-cloud", discovered: true, name: agent.name },
    });
    store.appendEvent({ ...base, kind: "state_changed", payload: { runId: agent.id, status, cursorStatus: raw } });
    if (TERMINAL.has(status)) {
      store.appendEvent({ ...base, kind: "reported", payload: { runId: agent.id, status, summary: agent.summary } });
    }
    registered++;
  }
  return registered;
}

/**
 * Sweep-side cloud reconcile: one list call reaps terminal statuses for open
 * cursor runs and discovers unknown factory agents.
 */
export async function reconcileCloudRuns(
  store: Store,
  apiKey: string,
): Promise<{ reaped: number; discovered: number }> {
  const agents = await listCloudAgents(apiKey);
  if (!agents) return { reaped: 0, discovered: 0 };
  const byId = new Map(agents.map((a) => [a.id, a]));
  let reaped = 0;
  for (const run of openCursorRuns(store)) {
    const agent = byId.get(run.agentId);
    const raw = typeof agent?.status === "string" ? agent.status : "";
    const status = mapCloudStatus(raw);
    if (!agent || !TERMINAL.has(status) || lastStatus(store, run.runId) === status) continue;
    const base = { entityKind: run.entityKind, entityId: run.entityId, actor: "runwatch", runId: run.runId };
    store.appendEvent({ ...base, kind: "state_changed", payload: { runId: run.runId, status, cursorStatus: raw } });
    store.appendEvent({ ...base, kind: "reported", payload: { runId: run.runId, status, summary: agent.summary } });
    reaped++;
  }
  return { reaped, discovered: discoverCloudRuns(store, agents) };
}

export interface CancelOutcome {
  ok: boolean;
  message: string;
}

/**
 * Cancels one dispatched run. Cursor runs go through the cloud seam. Local
 * runs only get a note event: the orchestrator owns local process control.
 * Unknown run ids are an error result, not a throw.
 */
export async function cancelFactoryRun(
  store: Store,
  runId: string,
  cloud: CursorCloud = defaultCursorCloud,
): Promise<CancelOutcome> {
  const rows = store.db
    .prepare("SELECT * FROM events WHERE kind = 'dispatched' ORDER BY ts DESC, id DESC")
    .all() as unknown as EventRow[];
  const row = rows.find((r) => {
    const p = payloadOf(r);
    return p.runId === runId || r.run_id === runId;
  });
  if (!row) return { ok: false, message: `unknown run id: ${runId}` };

  const p = payloadOf(row);
  const backend = typeof p.backend === "string" ? p.backend : "local";

  if (backend === "cursor") {
    const agentId = typeof p.agentId === "string" ? p.agentId : null;
    if (!agentId) return { ok: false, message: `run ${runId} has no agent id recorded; cannot cancel` };
    if (!process.env.CURSOR_API_KEY) return { ok: false, message: "CURSOR_API_KEY is not set; cannot cancel a cursor run" };
    try {
      await cloud.cancel(runId, agentId);
    } catch (err) {
      return { ok: false, message: `cancel failed: ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  store.appendEvent({
    entityKind: row.entity_kind,
    entityId: row.entity_id,
    kind: "note",
    actor: "user",
    runId,
    payload: { text: `cancel requested for run ${runId}`, action: "cancel", backend },
  });
  return { ok: true, message: backend === "cursor" ? `cancelled cursor run ${runId}` : `cancel noted for local run ${runId}; the orchestrator owns local process control` };
}

// ---------------------------------------------------------------------------
// Local run tracking: read pi-subagents async run state from disk.
// Read-only. A missing status.json means the run has not materialized; skip.

const LOCAL_TERMINAL = new Set(["complete", "failed", "stopped"]);
const LOCAL_SUMMARY_CAP = 1000;

interface OpenLocalRun {
  runId: string;
  entityKind: string;
  entityId: string;
  ts: number;
}

/** Dispatched local runs with no terminal event tied to their run id. */
function openLocalRuns(store: Store): OpenLocalRun[] {
  const rows = store.db
    .prepare("SELECT * FROM events WHERE kind = 'dispatched' ORDER BY ts, id")
    .all() as unknown as EventRow[];
  const runs: OpenLocalRun[] = [];
  for (const row of rows) {
    const p = payloadOf(row);
    const backend = typeof p.backend === "string" ? p.backend : "local";
    if (backend !== "local") continue;
    const runId = typeof p.runId === "string" ? p.runId : row.run_id;
    if (!runId) continue;
    const terminal = store.db
      .prepare(
        `SELECT 1 FROM events
         WHERE (kind = 'reported' AND (json_extract(payload, '$.runId') = ? OR run_id = ?))
            OR (kind = 'state_changed' AND json_extract(payload, '$.runId') = ?
                AND json_extract(payload, '$.state') IN ('complete', 'failed', 'stopped'))
         LIMIT 1`,
      )
      .get(runId, runId, runId);
    if (terminal) continue;
    runs.push({ runId, entityKind: row.entity_kind, entityId: row.entity_id, ts: row.ts });
  }
  return runs;
}

function lastLocalState(store: Store, runId: string): string | null {
  const row = store.db
    .prepare(
      `SELECT payload FROM events
       WHERE kind = 'state_changed' AND json_extract(payload, '$.runId') = ?
       ORDER BY ts DESC, id DESC LIMIT 1`,
    )
    .get(runId) as { payload: string | null } | undefined;
  if (!row?.payload) return null;
  const state = payloadOf({ payload: row.payload } as EventRow).state;
  return typeof state === "string" ? state : null;
}

function readLocalState(runDir: string): string | null {
  try {
    const parsed = JSON.parse(readFileSync(join(runDir, "status.json"), "utf8"));
    return typeof parsed.state === "string" ? parsed.state : null;
  } catch {
    return null;
  }
}

export interface PollLocalOptions {
  /** Async run roots to scan. Defaults to the pi-subagents temp dirs. */
  roots?: string[];
}

const STALE_RUN_MS = 2 * 60 * 60 * 1000;

export interface ReapOptions {
  roots?: string[];
  now?: number;
  /** Age after which a run with no run directory is declared stopped. */
  staleMs?: number;
}

/**
 * Sweep-side local reaper. Terminal status.json states land their events;
 * runs whose directory never materialized land stopped after staleMs.
 * Idempotent: a reaped run leaves the open set. Returns runs reaped.
 */
export async function reapStaleLocalRuns(store: Store, opts?: ReapOptions): Promise<number> {
  const now = opts?.now ?? Date.now();
  const staleMs = opts?.staleMs ?? STALE_RUN_MS;
  const roots = opts?.roots ?? asyncRunRoots();
  let reaped = 0;
  for (const run of openLocalRuns(store)) {
    try {
      const runDir = findAsyncRunDir(run.runId, roots);
      const state = runDir ? readLocalState(runDir) : null;
      const terminal = state && LOCAL_TERMINAL.has(state);
      const stale = !runDir && now - run.ts > staleMs;
      if (!terminal && !stale) continue;
      const finalState = terminal ? state : "stopped";
      const base = { entityKind: run.entityKind, entityId: run.entityId, actor: "runwatch", runId: run.runId };
      store.appendEvent({ ...base, kind: "state_changed", payload: { runId: run.runId, state: finalState } });
      const tail = runDir ? latestOutputTail(runDir) : "";
      const summary = terminal
        ? tail.length > LOCAL_SUMMARY_CAP
          ? `${tail.slice(0, LOCAL_SUMMARY_CAP)}…`
          : tail
        : "run directory never materialized; reaped as stale";
      store.appendEvent({ ...base, kind: "reported", payload: { runId: run.runId, state: finalState, summary } });
      reaped++;
    } catch {
      // one bad run must not stop the sweep
    }
  }
  return reaped;
}

/**
 * Polls every open local run once against its pi-subagents run directory.
 * A changed state lands a state_changed event with {runId, state}. Terminal
 * states (complete, failed, stopped) additionally land a reported event with
 * the output log tail as summary. Runs without a status.json yet are skipped
 * quietly. Per-run failures are swallowed. When notify is given it fires
 * once per landed transition.
 */
export async function pollLocalRuns(
  store: Store,
  opts?: PollLocalOptions,
  notify?: (message: string, level: "info" | "action") => void,
): Promise<void> {
  const roots = opts?.roots ?? asyncRunRoots();
  for (const run of openLocalRuns(store)) {
    try {
      const runDir = findAsyncRunDir(run.runId, roots);
      if (!runDir) continue;
      const state = readLocalState(runDir);
      if (!state) continue;
      const prev = lastLocalState(store, run.runId);
      if (prev === state) continue;

      const base = {
        entityKind: run.entityKind,
        entityId: run.entityId,
        actor: "runwatch",
        runId: run.runId,
      };
      store.appendEvent({
        ...base,
        kind: "state_changed",
        payload: { runId: run.runId, state },
      });
      notify?.(`FACTORY local run ${run.runId}: ${prev ?? "dispatched"} -> ${state}`, "info");
      if (LOCAL_TERMINAL.has(state)) {
        const tail = latestOutputTail(runDir);
        store.appendEvent({
          ...base,
          kind: "reported",
          payload: {
            runId: run.runId,
            state,
            summary: tail.length > LOCAL_SUMMARY_CAP ? `${tail.slice(0, LOCAL_SUMMARY_CAP)}…` : tail,
          },
        });
      }
    } catch {
      // one bad run must not stop the poll
    }
  }
}

// ---------------------------------------------------------------------------
// Cancel seam: the TUI drops marker files named <runId> in the cancel dir.
// Each marker triggers cancelFactoryRun and is then deleted. A bad marker is
// deleted anyway; this reader never throws.

export const CANCEL_DIR = join(homedir(), ".pi", "agent", "factory", "cancel");

/**
 * Drains the cancel marker directory. Returns the number of markers seen.
 * Every marker is deleted after handling, including unknown run ids.
 */
export async function drainCancelMarkers(
  store: Store,
  dir: string = CANCEL_DIR,
  cloud: CursorCloud = defaultCursorCloud,
): Promise<number> {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return 0;
  }
  let drained = 0;
  for (const entry of entries) {
    drained++;
    try {
      await cancelFactoryRun(store, entry, cloud);
    } catch {
      // a bad marker must not stop the drain
    }
    try {
      rmSync(join(dir, entry), { force: true });
    } catch {
      // deletion is best-effort; a stuck marker re-fails next poll
    }
  }
  return drained;
}
