import type { Executor } from "./executor.ts";
import type { RunHandle, RunResult, WorkerTask } from "./tasks.ts";
import { loadConfig } from "./config.ts";

// cursor.ts — the cloud backend. Wraps @cursor/sdk Agent runs.
//
// The SDK is imported lazily inside dispatch/wait so the extension loads
// cleanly without Cursor. dispatch() THROWS on any not-configured or failed
// path: a fake handle would be recorded as a successful dispatch and the run
// would never exist. Failures must be loud.
//
// Skills: cloud agents on the Cursor runtime pick up .cursor/skills from the
// repo on their own. buildWorkerPrompt also inlines the skill names, so the
// instruction is explicit even when that pickup misses.

const DEFAULT_WAIT_TIMEOUT_MS = 30 * 60_000;

// Factory role to Cursor model id. These are CURSOR model ids (see
// Cursor.models.list()), not pi model ids. A pi pin like "claude-opus-4.1"
// does not resolve on the Cursor cloud runtime, so the role decides and
// task.model is only the fallback for unknown roles.
const ROLE_MODEL: Record<string, string> = {
  worker: "composer-2.5",
  reviewer: "gpt-5.5",
  verifier: "composer-2.5",
  deslop: "composer-2.5",
  ponytail: "composer-2.5",
  planner: "gpt-5.5",
};

type CursorSdk = typeof import("@cursor/sdk");

interface CursorRunInfo {
  agentId: string;
  apiKey: string;
}

export interface CursorExecutorOptions {
  /** Path to the factory config. Defaults to ~/.pi/agent/factory/config.json. */
  configPath?: string;
  /** Repo URL override. When set, the config file is not consulted. */
  repoUrl?: string;
  /** API key override. Defaults to process.env.CURSOR_API_KEY. */
  apiKey?: string;
  /** Max time wait() blocks on a cloud run. Default 30 minutes. */
  waitTimeoutMs?: number;
}

async function loadSdk(): Promise<CursorSdk | null> {
  try {
    return await import("@cursor/sdk");
  } catch {
    return null;
  }
}

function toRepoUrl(repo: string): string {
  return repo.startsWith("http") ? repo : `https://github.com/${repo}`;
}

/**
 * Cloud backend via @cursor/sdk. dispatch creates a cloud agent pinned to
 * task.branch and sends task.prompt. wait blocks on the run (with a timeout)
 * and maps the SDK result to RunResult. cancel cancels the cloud run.
 *
 * Configuration comes from the factory config ({ repo }) plus
 * CURSOR_API_KEY. dispatch() throws with the reason when anything is
 * missing; the tool layer lets the throw surface as a tool error.
 */
export class CursorExecutor implements Executor {
  private readonly options: CursorExecutorOptions;
  private readonly runs = new Map<string, CursorRunInfo>();

  constructor(options?: CursorExecutorOptions) {
    this.options = options ?? {};
  }

  async dispatch(task: WorkerTask): Promise<RunHandle> {
    const apiKey = this.options.apiKey ?? process.env.CURSOR_API_KEY;
    if (!apiKey) {
      throw new Error("CURSOR_API_KEY is not set.");
    }
    const sdk = await loadSdk();
    if (!sdk) {
      throw new Error("@cursor/sdk is not installed. Run npm install in the factory extension directory.");
    }
    const repoUrl = this.options.repoUrl ?? this.repoFromConfig();
    if (!repoUrl) {
      throw new Error("No repo configured. Set repo in ~/.pi/agent/factory/config.json.");
    }

    let run;
    try {
      const agent = await sdk.Agent.create({
        apiKey,
        model: { id: ROLE_MODEL[task.role] ?? task.model },
        cloud: { repos: [{ url: toRepoUrl(repoUrl), startingRef: task.branch }] },
      });
      run = await agent.send(task.prompt);
    } catch (err) {
      throw new Error(`Cursor dispatch failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    this.runs.set(run.id, { agentId: run.agentId, apiKey });
    return { id: run.id, backend: "cursor" };
  }

  async wait(handle: RunHandle): Promise<RunResult> {
    const info = this.runs.get(handle.id);
    if (!info) {
      return {
        outcome: "error",
        evidence: `Unknown Cursor run id "${handle.id}". wait() needs the CursorExecutor instance that dispatched it.`,
      };
    }
    const sdk = await loadSdk();
    if (!sdk) {
      return { outcome: "error", evidence: "@cursor/sdk is not installed." };
    }

    let run;
    try {
      run = await sdk.Agent.getRun(handle.id, { runtime: "cloud", agentId: info.agentId, apiKey: info.apiKey });
    } catch (err) {
      return { outcome: "error", evidence: `Failed to fetch run: ${err instanceof Error ? err.message : String(err)}` };
    }

    const timeoutMs = this.options.waitTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout>;
    const result = await Promise.race([
      run.wait().catch((err: unknown) => err as Error),
      new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), timeoutMs);
        timer.unref?.();
      }),
    ]);
    clearTimeout(timer!);

    if (result === "timeout") {
      return { outcome: "timeout", evidence: `Run ${handle.id} did not finish within ${timeoutMs}ms.` };
    }
    if (result instanceof Error) {
      return { outcome: "error", evidence: `Run wait failed: ${result.message}` };
    }
    return { outcome: result.status, evidence: evidenceOf(result) };
  }

  /**
   * Returns the Cursor cloud agent id for a dispatched run, when this
   * instance dispatched it. The cloud API needs the agent id for getRun and
   * cancel, so callers persist it next to the run id (dispatched event
   * payload) at dispatch time.
   */
  agentIdFor(runId: string): string | undefined {
    return this.runs.get(runId)?.agentId;
  }

  async cancel(handle: RunHandle): Promise<void> {
    const info = this.runs.get(handle.id);
    if (!info) return;
    const sdk = await loadSdk();
    if (!sdk) return;
    try {
      const run = await sdk.Agent.getRun(handle.id, { runtime: "cloud", agentId: info.agentId, apiKey: info.apiKey });
      await run.cancel();
    } catch {
      // Best-effort. A finished or unreachable run needs no cancel.
    }
  }

  private repoFromConfig(): string | null {
    return loadConfig(this.options.configPath).repo;
  }
}

function evidenceOf(result: {
  result?: string;
  error?: { message: string };
  git?: { branches: Array<{ prUrl?: string }> };
}): string {
  const parts: string[] = [];
  if (result.error?.message) parts.push(`Error: ${result.error.message}`);
  if (result.result) parts.push(result.result);
  for (const branch of result.git?.branches ?? []) {
    if (branch.prUrl) parts.push(`PR: ${branch.prUrl}`);
  }
  return parts.length > 0 ? parts.join("\n") : "(no result text)";
}
