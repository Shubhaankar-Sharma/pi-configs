import type { RunHandle, RunResult, WorkerTask } from "./tasks.ts";
import { CursorExecutor } from "./cursor.ts";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";

// executor.ts — the factory's execution layer interface and the local backend.
//
// BOUNDARY: the orchestrator LLM drives pi subagents. LocalExecutor does not
// and cannot spawn them — there is no public pi-internal API for that, and
// faking one would lie about what ran. dispatch() records intent (ledger
// append + handle) and returns. The orchestrator then launches the subagent
// itself and calls track() with the pi-subagents async run directory, so
// wait() can read the run's output. LocalExecutor tracks; pi executes.

const LOG_TAIL_CHARS = 4000;

/**
 * One worker run, backend-agnostic. dispatch starts (or records) a run and
 * returns a handle. wait blocks until the run reaches a terminal state or a
 * state it can report. cancel is best-effort and backend-specific.
 *
 * RunResult.outcome vocabulary: "completed", "error", "cancelled",
 * "timeout", "pending", "not_configured". evidence is human-readable proof
 * (log tail, result text, PR link) or the reason for a non-terminal state.
 */
export interface Executor {
  dispatch(task: WorkerTask): Promise<RunHandle>;
  wait(handle: RunHandle): Promise<RunResult>;
  cancel(handle: RunHandle): Promise<void>;
}

interface LocalRun {
  task: WorkerTask;
  runDir?: string;
  cancelled: boolean;
}

function ledgerAppend(ledgerPath: string, entry: Record<string, unknown>): void {
  try {
    mkdirSync(dirname(ledgerPath), { recursive: true });
    appendFileSync(ledgerPath, JSON.stringify({ ts: Date.now(), ...entry }) + "\n");
  } catch {
    // The ledger is a convenience record, not the source of truth.
    // The factory DB (events) is. Never fail a dispatch over it.
  }
}

/**
 * Directories that hold pi-subagents async runs: <base>/pi-subagents-*
 * /async-subagent-runs for the temp dir and ~/.pi. When TMPDIR is unset,
 * macOS per-user temp dirs under /var/folders are scanned as a fallback.
 */
export function asyncRunRoots(): string[] {
  const bases = [tmpdir(), join(homedir(), ".pi")];
  if (!process.env.TMPDIR) {
    try {
      for (const l1 of readdirSync("/var/folders")) {
        for (const l2 of readdirSync(join("/var/folders", l1))) {
          bases.push(join("/var/folders", l1, l2, "T"));
        }
      }
    } catch {
      // no /var/folders on this platform
    }
  }
  const roots: string[] = [];
  for (const base of bases) {
    let entries: string[];
    try {
      entries = readdirSync(base);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.startsWith("pi-subagents-")) continue;
      const candidate = join(base, entry, "async-subagent-runs");
      if (existsSync(candidate)) roots.push(candidate);
    }
  }
  return roots;
}

/**
 * Resolves a run id to its async run directory: exact directory name first,
 * then a directory whose name starts with the run id. Returns null when no
 * run directory exists yet. Read-only.
 */
export function findAsyncRunDir(runId: string, roots: string[] = asyncRunRoots()): string | null {
  for (const root of roots) {
    const exact = join(root, runId);
    if (existsSync(exact)) return exact;
    let entries: string[];
    try {
      entries = readdirSync(root);
    } catch {
      continue;
    }
    const prefixed = entries.find((e) => e.startsWith(runId));
    if (prefixed) return join(root, prefixed);
  }
  return null;
}

export function latestOutputTail(runDir: string): string {
  let files: string[];
  try {
    files = readdirSync(runDir)
      .filter((f) => /^output-\d+\.log$/.test(f))
      .sort();
  } catch {
    return "(run directory not readable)";
  }
  if (files.length === 0) return "(no output yet)";
  try {
    const text = readFileSync(join(runDir, files[files.length - 1]), "utf8");
    return text.length > LOG_TAIL_CHARS ? text.slice(-LOG_TAIL_CHARS) : text;
  } catch {
    return "(output not readable)";
  }
}

function statusState(runDir: string): string | null {
  try {
    const parsed = JSON.parse(readFileSync(join(runDir, "status.json"), "utf8"));
    return typeof parsed.state === "string" ? parsed.state : null;
  } catch {
    return null;
  }
}

/**
 * Local backend. Tracks pi-subagents async runs that the orchestrator
 * launches. dispatch is a durable record of intent plus a handle; it spawns
 * nothing. wait reads the run's status.json and output logs once the run
 * directory is known, and reports "pending" until then.
 */
export class LocalExecutor implements Executor {
  private readonly ledgerPath: string;
  private readonly runs = new Map<string, LocalRun>();

  constructor(ledgerPath?: string) {
    this.ledgerPath =
      ledgerPath ?? join(homedir(), ".pi", "agent", "factory", "executor-runs.jsonl");
  }

  async dispatch(task: WorkerTask): Promise<RunHandle> {
    const id = `local-${task.issueNumber}-${Date.now()}`;
    this.runs.set(id, { task, cancelled: false });
    ledgerAppend(this.ledgerPath, {
      event: "dispatch",
      id,
      issueNumber: task.issueNumber,
      role: task.role,
      branch: task.branch,
      model: task.model,
      skills: task.skills,
    });
    return { id, backend: "local" };
  }

  /**
   * Associates a handle with a pi-subagents async run directory. The
   * orchestrator calls this after launching the subagent. Without it, wait()
   * falls back to a directory named after the handle id under the async run
   * roots, then reports "pending".
   */
  track(handleId: string, runDir: string): void {
    const run = this.runs.get(handleId);
    if (run) run.runDir = runDir;
  }

  async wait(handle: RunHandle): Promise<RunResult> {
    const run = this.runs.get(handle.id);
    if (run?.cancelled) {
      return { outcome: "cancelled", evidence: "Run cancelled before completion." };
    }

    const runDir = run?.runDir ?? this.findRunDir(handle.id);
    if (!runDir) {
      return {
        outcome: "pending",
        evidence:
          "No subagent run is associated with this handle yet. " +
          "The orchestrator launches the subagent and calls track() with its run directory.",
      };
    }

    const tail = latestOutputTail(runDir);
    const state = statusState(runDir);
    if (state === "complete") {
      return { outcome: "completed", evidence: tail };
    }
    if (state === "error" || state === "failed") {
      return { outcome: "error", evidence: tail };
    }
    if (run?.cancelled) {
      return { outcome: "cancelled", evidence: tail };
    }
    return { outcome: "pending", evidence: tail };
  }

  async cancel(handle: RunHandle): Promise<void> {
    const run = this.runs.get(handle.id);
    if (run) run.cancelled = true;
    // The orchestrator owns the subagent process. We cannot kill it from
    // here; we only mark the handle so wait() reports cancelled.
    ledgerAppend(this.ledgerPath, { event: "cancel", id: handle.id });
  }

  private findRunDir(handleId: string): string | null {
    return findAsyncRunDir(handleId);
  }
}

export type BackendChoice = "auto" | "cursor" | "local";

/**
 * The factory's default executor. Selection rule: Cursor cloud when
 * CURSOR_API_KEY is set (the factory's primary line), LocalExecutor
 * otherwise. A CursorExecutor without a key throws at dispatch, so the key
 * check happens here, once.
 */
export function defaultExecutor(): Executor {
  return process.env.CURSOR_API_KEY ? new CursorExecutor() : new LocalExecutor();
}

/**
 * Resolves a backend choice to an executor. "auto" (or undefined) defers to
 * defaultExecutor(). Explicit choices construct that backend directly; a
 * forced "cursor" without a key throws at dispatch with the reason.
 */
export function pickExecutor(backend?: BackendChoice): Executor {
  if (backend === "cursor") return new CursorExecutor();
  if (backend === "local") return new LocalExecutor();
  return defaultExecutor();
}
