/**
 * Factory commands. /factory renders the dashboard, /factory why explains
 * an entity, /factory add takes an issue in, /factory escalate files a
 * proposal. Table and narrative builders are pure and exported for tests.
 */

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { entityId, Store, type EventRow } from "./store.ts";
import { FACTORY_DIR, loadConfig, type FactoryConfig } from "./config.ts";
import { closeMergedPrs, type GhRunner } from "./watcher.ts";
import { syncFromGitHub } from "./sync.ts";
import { reapStaleLocalRuns, reconcileCloudRuns } from "./runwatch.ts";
import { syncLinear, syncFromLinear } from "./linear.ts";
import { isFactoryEnabled, setFactoryEnabled } from "./enable.ts";

interface DashboardRow {
  stream: string;
  issue: string;
  pr: string;
  loops: number;
  ci: string;
  verdict: string;
}

/** Renders a plain-text table. Columns size to the widest cell. */
export function renderTable(headers: string[], rows: string[][]): string {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)));
  const line = (cells: string[]) => cells.map((c, i) => (c ?? "").padEnd(widths[i])).join("  ").trimEnd();
  const divider = widths.map((w) => "-".repeat(w)).join("  ");
  return [line(headers), divider, ...rows.map(line)].join("\n");
}

/** Latest event kind for an entity, or undefined. */
function latestKind(store: Store, kind: string, id: string): string | undefined {
  return store.status().find((s) => s.entity_kind === kind && s.entity_id === id)?.kind;
}

/** Builds the dashboard: one row per issue, then open problems. */
export function buildDashboard(store: Store): string {
  const loops = new Map(store.loopCounts().map((l) => [l.entity_id, l.loops]));
  const rows: DashboardRow[] = [];

  for (const issue of store.listIssues()) {
    const stream = issue.stream_id
      ? store.listStreams().find((s) => s.id === issue.stream_id)?.name ?? "?"
      : "unassigned";
    const prs = store.listPrs().filter((p) => p.issue_number === issue.number);
    if (prs.length === 0) {
      rows.push({ stream, issue: String(issue.number), pr: "-", loops: 0, ci: "-", verdict: "-" });
      continue;
    }
    for (const pr of prs) {
      const prId = entityId("pr", pr.number);
      const lastKind = latestKind(store, "pr", prId);
      const ci = lastKind === "ci_red" ? "red" : lastKind === "ci_green" ? "green" : "-";
      const verdict = latestVerdict(store, prId);
      rows.push({
        stream,
        issue: String(issue.number),
        pr: String(pr.number),
        loops: loops.get(prId) ?? 0,
        ci,
        verdict,
      });
    }
  }

  const table = renderTable(
    ["stream", "issue", "pr", "loops", "ci", "verdict"],
    rows.map((r) => [r.stream, r.issue, r.pr, String(r.loops), r.ci, r.verdict]),
  );

  const footer = isFactoryEnabled(store) ? "FACTORY ON" : "FACTORY OFF";
  const problems = store.openProblems();
  if (problems.length === 0) return `${table}\n\nopen problems: none\n${footer}`;
  const problemLines = problems.map((p) => {
    let detail = "";
    try {
      const payload = p.payload ? (JSON.parse(p.payload) as Record<string, unknown>) : {};
      detail =
        (Array.isArray(payload.checks) ? payload.checks.join(", ") : "") ||
        String(payload.text ?? payload.reason ?? payload.verdict ?? "");
    } catch {
      detail = "";
    }
    return `  ${p.kind} ${p.entity_id}${detail ? `: ${detail}` : ""}`;
  });
  return `${table}\n\nopen problems:\n${problemLines.join("\n")}\n${footer}`;
}

function latestVerdict(store: Store, prId: string): string {
  const events = store.eventsFor("pr", prId).filter((e) => e.kind === "review_verdict");
  const last = events.at(-1);
  if (!last?.payload) return "-";
  try {
    return String((JSON.parse(last.payload) as { verdict?: string }).verdict ?? "-");
  } catch {
    return "-";
  }
}

/**
 * Builds the causal narrative for an issue or PR number: plan lifecycle,
 * dispatches, reports, verdicts, steers, and evidence paths in ts order.
 */
export function buildWhy(store: Store, kind: "issue" | "pr", n: number): string {
  const related: Array<[string, string]> = [];
  let issueNumber: number | null = null;

  if (kind === "issue") {
    issueNumber = n;
  } else {
    const pr = store.getPr(n);
    issueNumber = pr?.issue_number ?? null;
  }

  related.push([kind, entityId(kind, n)]);
  if (kind === "issue") {
    related.push(["plan", entityId("plan", n)]);
    for (const pr of store.listPrs().filter((p) => p.issue_number === n)) {
      related.push(["pr", entityId("pr", pr.number)]);
    }
  } else if (issueNumber !== null) {
    related.push(["issue", entityId("issue", issueNumber)]);
    related.push(["plan", entityId("plan", issueNumber)]);
  }

  const events: EventRow[] = related
    .flatMap(([k, id]) => store.eventsFor(k, id))
    .sort((a, b) => a.ts - b.ts || a.id - b.id);

  if (events.length === 0) return `no factory events for ${kind} #${n}`;

  const lines = events.map((e) => {
    const when = new Date(e.ts).toISOString();
    let detail = "";
    if (e.payload) {
      try {
        const p = JSON.parse(e.payload) as Record<string, unknown>;
        detail = String(p.summary ?? p.text ?? p.verdict ?? p.title ?? p.reason ?? p.status ?? "");
        if (typeof p.evidencePath === "string" && p.evidencePath) detail += ` [evidence: ${p.evidencePath}]`;
        if (typeof p.role === "string") detail = `${p.role} (${String(p.model ?? "?")}) ${detail}`.trim();
      } catch {
        detail = "";
      }
    }
    const run = e.run_id ? ` run=${e.run_id}` : "";
    const actor = e.actor ? ` by ${e.actor}` : "";
    return `${when}  ${e.entity_id}  ${e.kind}${actor}${run}${detail ? `  ${detail}` : ""}`;
  });

  return `why ${kind} #${n}:\n${lines.join("\n")}`;
}

interface RunRow {
  runId: string;
  backend: string;
  entity: string;
  role: string;
  model: string;
  ts: number;
}

function parsePayload(raw: string | null): Record<string, unknown> {
  if (!raw) return {};
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/**
 * Runs still on the line: every dispatched run with no reported event tied
 * to its run id. A state_changed with a terminal status still shows (with
 * its prUrl) until the report lands.
 */
function openRuns(store: Store): RunRow[] {
  const rows = store.db
    .prepare("SELECT * FROM events WHERE kind = 'dispatched' ORDER BY ts, id")
    .all() as unknown as EventRow[];
  const runs: RunRow[] = [];
  for (const row of rows) {
    const p = parsePayload(row.payload);
    const runId = typeof p.runId === "string" ? p.runId : row.run_id;
    if (!runId) continue;
    const reported = store.db
      .prepare("SELECT 1 FROM events WHERE kind = 'reported' AND json_extract(payload, '$.runId') = ? LIMIT 1")
      .get(runId);
    if (reported) continue;
    runs.push({
      runId,
      backend: typeof p.backend === "string" ? p.backend : "local",
      entity: row.entity_id,
      role: String(p.role ?? "?"),
      model: String(p.model ?? "?"),
      ts: row.ts,
    });
  }
  return runs;
}

function lastRunStatus(store: Store, runId: string): string {
  const row = store.db
    .prepare(
      "SELECT payload FROM events WHERE kind = 'state_changed' AND json_extract(payload, '$.runId') = ? ORDER BY ts DESC, id DESC LIMIT 1",
    )
    .get(runId) as { payload: string | null } | undefined;
  if (!row) return "dispatched";
  const p = parsePayload(row.payload);
  const status = String(p.status ?? "?");
  return typeof p.prUrl === "string" ? `${status} ${p.prUrl}` : status;
}

function ageOf(ts: number, now: number): string {
  const minutes = Math.max(0, Math.round((now - ts) / 60_000));
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`;
}

/** Fleet view: one row per open run. */
export function buildRuns(store: Store, now: number = Date.now()): string {
  const runs = openRuns(store);
  if (runs.length === 0) return "no open runs";
  return renderTable(
    ["run", "backend", "issue", "role", "model", "age", "last status"],
    runs.map((r) => [r.runId, r.backend, r.entity, r.role, r.model, ageOf(r.ts, now), lastRunStatus(store, r.runId)]),
  );
}

/** Picks a stream for a new issue: name match in text, else unassigned. */
function inferStream(store: Store, text: string): string {
  const lower = text.toLowerCase();
  for (const stream of store.listStreams()) {
    if (lower.includes(stream.name.toLowerCase())) return stream.name;
  }
  return "unassigned";
}

/**
 * Finds issues in the store that are no longer tracker sub-issues and have
 * no linked PR. Report only; nothing is deleted.
 */
async function findOrphans(store: Store, cfg: FactoryConfig, gh: GhRunner): Promise<number[]> {
  if (!cfg.repo) return [];
  const current = new Set<number>();
  for (const tracker of cfg.trackerIssues) {
    const raw = await gh(["api", `repos/${cfg.repo}/issues/${tracker}/sub_issues`, "--paginate", "--jq", ".[] | .number"]);
    if (raw === null) continue;
    for (const line of raw.split("\n")) {
      const n = Number(line.trim());
      if (Number.isInteger(n)) current.add(n);
    }
  }
  const linked = new Set(store.listPrs().map((p) => p.issue_number).filter((n): n is number => n !== null));
  return store
    .listIssues()
    .filter((i) => !current.has(i.number) && !linked.has(i.number))
    .map((i) => i.number);
}

/**
 * One-shot reconcile, shared by /factory sweep and the factory_sweep tool.
 * Steps: full sync, merge-close, stale-run reaper (local and cursor),
 * orphan report. Safe to run repeatedly: every step is idempotent.
 */
export async function runSweep(store: Store, cfg: FactoryConfig, gh: GhRunner): Promise<string> {
  const lines: string[] = [];

  if (cfg.repo) {
    const r = await syncFromGitHub(store, cfg, gh);
    lines.push(`sync: ${r.issues} issues, ${r.prs} open PRs, ${r.linked} linked`);
  } else {
    lines.push("sync: skipped (no repo configured)");
  }

  const merges = await closeMergedPrs(store, gh);
  const changed = merges.filter((m) => m.newly || m.closedIssues.length > 0);
  const closed = changed.flatMap((m) => m.closedIssues);
  lines.push(
    `merge-close: ${changed.length} merged PRs, ${closed.length} issues closed` +
      (closed.length > 0 ? ` (${closed.map((n) => `#${n}`).join(", ")})` : ""),
  );

  const localReaped = await reapStaleLocalRuns(store);
  lines.push(`local runs: ${localReaped} reaped`);

  const apiKey = process.env.CURSOR_API_KEY;
  if (apiKey) {
    const r = await reconcileCloudRuns(store, apiKey);
    lines.push(`cursor runs: ${r.reaped} reaped, ${r.discovered} discovered`);
  } else {
    lines.push("cursor runs: skipped (CURSOR_API_KEY not set)");
  }

  const orphans = await findOrphans(store, cfg, gh);
  lines.push(orphans.length > 0 ? `orphans (report only): ${orphans.map((n) => `#${n}`).join(", ")}` : "orphans: none");

  const linearKey = process.env.LINEAR_API_KEY;
  if (linearKey) {
    // Read-back first: in-place approvals in Linear become store events
    // before the outward sync maps states.
    const back = await syncFromLinear(store);
    lines.push(
      back === null
        ? "linear read-back: skipped"
        : `linear read-back: ${back.approved.length} plan approvals${back.error ? ` (${back.error})` : ""}`,
    );
    const r = await syncLinear(store, cfg);
    lines.push(
      r === null
        ? "linear: skipped"
        : `linear: ${r.created.length} created, ${r.updated.length} updated, ${r.mutations} mutations${r.failed ? `, ${r.failed} failed` : ""}${r.error ? ` (${r.error})` : ""}`,
    );
  } else {
    lines.push("linear: skipped (LINEAR_API_KEY not set)");
  }

  return `FACTORY sweep\n${lines.join("\n")}`;
}

/** Severity queue view for /factory next. */
export function buildNext(store: Store): string {
  const rows = store.nextIssues();
  const line = (r: (typeof rows)[number]) =>
    `  #${r.number} [${r.severity ?? "no-severity"}] ${r.title ?? "(no title)"}${r.blocked ? ` — blocked: ${r.blocked}` : ""}`;
  const ready = rows.filter((r) => !r.blocked);
  const blocked = rows.filter((r) => r.blocked);
  const parts = ["next:"];
  parts.push(...(ready.length > 0 ? ready.map(line) : ["  (nothing queued)"]));
  if (blocked.length > 0) parts.push("blocked:", ...blocked.map(line));
  return parts.join("\n");
}

export function registerCommands(pi: ExtensionAPI, store: Store, gh: GhRunner): void {
  pi.registerCommand("factory", {
    description:
      "Factory dashboard. Usage: /factory | /factory on|off | /factory next | /factory runs | /factory sweep | /factory why <issue-or-pr> | /factory add <issue> | /factory escalate <issue> <reason>",
    handler: async (args: string | undefined, ctx: ExtensionCommandContext) => {
      const input = args?.trim() ?? "";

      if (input === "on" || input === "off") {
        const on = input === "on";
        const sync = await setFactoryEnabled(store, on);
        const detail = sync ? ` (synced: ${sync.issues} issues, ${sync.prs} PRs, ${sync.linked} linked)` : "";
        ctx.ui.notify(`FACTORY ${on ? "ON" : "OFF"}${detail}`, "info");
        return;
      }

      if (input === "next") {
        ctx.ui.notify(buildNext(store), "info");
        return;
      }

      if (input === "runs") {
        ctx.ui.notify(buildRuns(store), "info");
        return;
      }

      // Sweep is an explicit user command: it runs in any pi, gated or not.
      if (input === "sweep") {
        ctx.ui.notify("factory sweep running...", "info");
        try {
          ctx.ui.notify(await runSweep(store, loadConfig(), gh), "info");
        } catch (err) {
          ctx.ui.notify(`factory sweep failed: ${err instanceof Error ? err.message : String(err)}`, "error");
        }
        return;
      }

      if (input.startsWith("why ")) {
        const n = Number(input.slice(4).replace(/^#/, "").trim());
        if (!Number.isInteger(n)) {
          ctx.ui.notify("usage: /factory why <issue-or-pr-number>", "error");
          return;
        }
        const text = store.getPr(n) ? buildWhy(store, "pr", n) : buildWhy(store, "issue", n);
        ctx.ui.notify(text, "info");
        return;
      }

      if (input.startsWith("add ")) {
        const n = Number(input.slice(4).replace(/^#/, "").trim());
        if (!Number.isInteger(n)) {
          ctx.ui.notify("usage: /factory add <issue-number>", "error");
          return;
        }
        const raw = await gh(["issue", "view", String(n), "--json", "title,body"]);
        let title = "";
        let body = "";
        if (raw) {
          try {
            const parsed = JSON.parse(raw) as { title?: string; body?: string };
            title = parsed.title ?? "";
            body = parsed.body ?? "";
          } catch {
            // keep empty title
          }
        }
        const streamName = inferStream(store, `${title}\n${body}`);
        const stream = streamName === "unassigned" ? null : store.getStream(streamName);
        store.upsertIssue({ number: n, streamId: stream?.id, title: title || undefined });
        store.appendEvent({
          entityKind: "issue",
          entityId: entityId("issue", n),
          kind: "registered",
          actor: "user",
          payload: { title, source: "add" },
        });
        store.appendEvent({
          entityKind: "issue",
          entityId: entityId("issue", n),
          kind: "state_changed",
          actor: "user",
          payload: { state: "triaged", stream: streamName },
        });
        ctx.ui.notify(`issue #${n} registered (${title || "no title"}) -> stream: ${streamName}`, "info");
        return;
      }

      if (input.startsWith("escalate ")) {
        const rest = input.slice(9).trim();
        const space = rest.indexOf(" ");
        const n = Number(rest.slice(0, space === -1 ? undefined : space).replace(/^#/, ""));
        const reason = space === -1 ? "(no reason given)" : rest.slice(space + 1).trim();
        if (!Number.isInteger(n)) {
          ctx.ui.notify("usage: /factory escalate <issue-number> <reason>", "error");
          return;
        }
        const dir = join(FACTORY_DIR, "proposals");
        mkdirSync(dir, { recursive: true });
        const proposalPath = join(dir, `issue-${n}.md`);
        writeFileSync(
          proposalPath,
          `# Escalation: issue #${n}\n\nReason: ${reason}\n\n## Proposal\n\n(fill in)\n`,
        );
        store.appendEvent({
          entityKind: "issue",
          entityId: entityId("issue", n),
          kind: "escalated",
          actor: "user",
          payload: { reason, proposalPath },
        });
        ctx.ui.notify(`issue #${n} escalated. Proposal: ${proposalPath}`, "warning");
        return;
      }

      ctx.ui.notify(buildDashboard(store), "info");
    },
  });
}
