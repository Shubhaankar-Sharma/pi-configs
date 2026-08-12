/**
 * Durable factory state. SQLite via node:sqlite. Zero npm deps.
 *
 * Events are the truth. Identity tables hold the latest known fields.
 * Current state is derived through the SQL views created here.
 *
 * Entity ids are strings everywhere: "issue:4077", "pr:123",
 * "stream:payments", "plan:4077".
 */

import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export type EntityKind = "stream" | "issue" | "pr" | "plan";

export const EVENT_KINDS = [
  "registered",
  "dispatched",
  "reported",
  "review_verdict",
  "steered",
  "verified",
  "ci_red",
  "ci_green",
  "bot_review",
  "escalated",
  "note",
  "state_changed",
  "plan_drafted",
  "plan_reviewed",
  "plan_approved",
  "plan_set_on_line",
] as const;

export type EventKind = (typeof EVENT_KINDS)[number];

export interface EventRow {
  id: number;
  ts: number;
  entity_kind: string;
  entity_id: string;
  kind: string;
  actor: string | null;
  run_id: string | null;
  payload: string | null;
}

export interface EventInput {
  entityKind: string;
  entityId: string;
  kind: EventKind | string;
  actor?: string;
  runId?: string;
  payload?: Record<string, unknown>;
  ts?: number;
}

export interface StreamRow {
  id: number;
  name: string;
  worktree: string | null;
  stack_root: string | null;
  created_at: number;
}

export interface IssueRow {
  number: number;
  stream_id: number | null;
  title: string | null;
  severity: string | null;
  /** GitHub issue state ('open' | 'closed'), synced from the tracker. */
  state: string | null;
}

export interface PrRow {
  number: number;
  issue_number: number | null;
  stream_id: number | null;
  branch: string | null;
  head_oid: string | null;
  draft: number | null;
  title: string | null;
  body: string | null;
  base_ref: string | null;
  state: string | null;
  merged_at: string | null;
  is_draft: number | null;
  review_decision: string | null;
  /** JSON array of requested reviewer logins, from sync.ts. */
  review_requests: string | null;
}

export type PlanStatus = "draft" | "in_review" | "approved" | "on_line" | "retired";

export interface PlanRow {
  id: number;
  issue_number: number;
  path: string | null;
  status: string;
}

export interface StatusRow {
  entity_kind: string;
  entity_id: string;
  kind: string;
  ts: number;
  payload: string | null;
}

export interface ProblemRow {
  entity_kind: string;
  entity_id: string;
  kind: string;
  ts: number;
  payload: string | null;
}

export interface LoopCountRow {
  entity_id: string;
  loops: number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS streams(
  id INTEGER PRIMARY KEY,
  name TEXT UNIQUE,
  worktree TEXT,
  stack_root TEXT,
  created_at INTEGER
);
CREATE TABLE IF NOT EXISTS issues(
  number INTEGER PRIMARY KEY,
  stream_id INTEGER REFERENCES streams(id),
  title TEXT,
  severity TEXT,
  state TEXT
);
CREATE TABLE IF NOT EXISTS prs(
  number INTEGER PRIMARY KEY,
  issue_number INTEGER,
  stream_id INTEGER,
  branch TEXT,
  head_oid TEXT,
  draft INTEGER,
  title TEXT,
  body TEXT,
  base_ref TEXT,
  state TEXT,
  merged_at TEXT,
  is_draft INTEGER,
  review_decision TEXT,
  review_requests TEXT
);
CREATE TABLE IF NOT EXISTS plans(
  id INTEGER PRIMARY KEY,
  issue_number INTEGER,
  path TEXT,
  status TEXT
);
CREATE TABLE IF NOT EXISTS events(
  id INTEGER PRIMARY KEY,
  ts INTEGER,
  entity_kind TEXT,
  entity_id TEXT,
  kind TEXT,
  actor TEXT,
  run_id TEXT,
  payload TEXT
);
CREATE TABLE IF NOT EXISTS linear_links(
  entity_id TEXT PRIMARY KEY,
  linear_id TEXT,
  linear_identifier TEXT
);
CREATE TABLE IF NOT EXISTS linear_meta(
  key TEXT PRIMARY KEY,
  value TEXT
);
CREATE TABLE IF NOT EXISTS stage_skills(
  stage TEXT,
  skill TEXT,
  PRIMARY KEY (stage, skill)
);
CREATE INDEX IF NOT EXISTS idx_events_entity ON events(entity_kind, entity_id, ts);
CREATE INDEX IF NOT EXISTS idx_events_kind ON events(kind, ts);

CREATE VIEW IF NOT EXISTS v_status AS
SELECT e.entity_kind, e.entity_id, e.kind, e.ts, substr(coalesce(e.payload, ''), 1, 200) AS payload
FROM events e
JOIN (
  SELECT entity_kind, entity_id, max(ts * 1000000 + id) AS marker
  FROM events
  GROUP BY entity_kind, entity_id
) latest
  ON latest.entity_kind = e.entity_kind
 AND latest.entity_id = e.entity_id
 AND latest.marker = e.ts * 1000000 + e.id;

CREATE VIEW IF NOT EXISTS v_open_problems AS
SELECT 'pr' AS entity_kind, r.entity_id, 'ci_red' AS kind, r.ts, r.payload
FROM events r
WHERE r.kind = 'ci_red'
  AND NOT EXISTS (
    SELECT 1 FROM events g
    WHERE g.entity_kind = r.entity_kind AND g.entity_id = r.entity_id
      AND g.kind = 'ci_green' AND (g.ts, g.id) > (r.ts, r.id)
  )
UNION ALL
SELECT 'pr', b.entity_id, 'bot_review', b.ts, b.payload
FROM events b
WHERE b.kind = 'bot_review'
  AND NOT EXISTS (
    SELECT 1 FROM events n
    WHERE n.entity_kind = b.entity_kind AND n.entity_id = b.entity_id
      AND n.kind = 'note' AND (n.ts, n.id) > (b.ts, b.id)
      AND json_extract(n.payload, '$.action') = 'addressed'
  )
UNION ALL
SELECT x.entity_kind, x.entity_id, 'escalated', x.ts, x.payload
FROM events x
WHERE x.kind = 'escalated'
  AND NOT EXISTS (
    SELECT 1 FROM events n
    WHERE n.entity_kind = x.entity_kind AND n.entity_id = x.entity_id
      AND n.kind = 'note' AND (n.ts, n.id) > (x.ts, x.id)
      AND json_extract(n.payload, '$.action') = 'resolved'
  );

CREATE VIEW IF NOT EXISTS v_loop_counts AS
SELECT entity_id, count(*) AS loops
FROM events
WHERE kind = 'steered'
GROUP BY entity_id;
`;

const PR_COLUMN_MIGRATIONS: Array<[string, string]> = [
  ["title", "TEXT"],
  ["body", "TEXT"],
  ["base_ref", "TEXT"],
  ["state", "TEXT"],
  ["merged_at", "TEXT"],
  ["is_draft", "INTEGER"],
  ["review_decision", "TEXT"],
  ["review_requests", "TEXT"],
];

const ISSUE_COLUMN_MIGRATIONS: Array<[string, string]> = [["state", "TEXT"]];

const STAGE_SKILLS: Array<[string, string]> = [
  ["plan", "shape"],
  ["plan_review", "pyramid-review"],
  ["implement", "formal-go"],
  ["review", "pyramid-review"],
  ["verify", "prove-findings"],
  ["deslop", "deslop"],
  ["ponytail", "ponytail-review"],
  ["investigate", "investigate"],
  ["escalate", "epic"],
];

const PLAN_ACTIONS: Record<string, { status: PlanStatus; event: EventKind }> = {
  draft: { status: "draft", event: "plan_drafted" },
  review: { status: "in_review", event: "plan_reviewed" },
  approve: { status: "approved", event: "plan_approved" },
  set_on_line: { status: "on_line", event: "plan_set_on_line" },
};

export function entityId(kind: EntityKind | string, id: number | string): string {
  return `${kind}:${id}`;
}

export class Store {
  readonly db: DatabaseSync;

  /**
   * Opens (and creates if needed) the factory database.
   * Pass ":memory:" for tests. Parent directories are created.
   */
  constructor(path: string) {
    if (path !== ":memory:") {
      mkdirSync(dirname(path), { recursive: true });
    }
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL");
    // Many pi processes hold this store (every subagent auto-loads the
    // extension): writers must wait, not fail, when another pi holds the lock.
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.exec(SCHEMA);
    // Databases created before these columns existed get them in place.
    // Fresh databases already have them through SCHEMA, so this is a no-op.
    const prCols = new Set(
      (this.db.prepare("PRAGMA table_info(prs)").all() as Array<{ name: string }>).map((c) => c.name),
    );
    for (const [col, type] of PR_COLUMN_MIGRATIONS) {
      if (!prCols.has(col)) this.db.exec(`ALTER TABLE prs ADD COLUMN ${col} ${type}`);
    }
    const issueCols = new Set(
      (this.db.prepare("PRAGMA table_info(issues)").all() as Array<{ name: string }>).map((c) => c.name),
    );
    for (const [col, type] of ISSUE_COLUMN_MIGRATIONS) {
      if (!issueCols.has(col)) this.db.exec(`ALTER TABLE issues ADD COLUMN ${col} ${type}`);
    }
    const insertSkill = this.db.prepare(
      "INSERT OR IGNORE INTO stage_skills(stage, skill) VALUES (?, ?)",
    );
    for (const [stage, skill] of STAGE_SKILLS) {
      insertSkill.run(stage, skill);
    }
  }

  close(): void {
    this.db.close();
  }

  /** Upserts a stream by name. Missing fields keep their previous values. */
  upsertStream(fields: { name: string; worktree?: string; stackRoot?: string }): StreamRow {
    this.db
      .prepare("INSERT INTO streams(name, created_at) VALUES (?, ?) ON CONFLICT(name) DO NOTHING")
      .run(fields.name, Date.now());
    if (fields.worktree !== undefined) {
      this.db.prepare("UPDATE streams SET worktree = ? WHERE name = ?").run(fields.worktree, fields.name);
    }
    if (fields.stackRoot !== undefined) {
      this.db.prepare("UPDATE streams SET stack_root = ? WHERE name = ?").run(fields.stackRoot, fields.name);
    }
    return this.getStream(fields.name)!;
  }

  getStream(name: string): StreamRow | undefined {
    return this.db.prepare("SELECT * FROM streams WHERE name = ?").get(name) as StreamRow | undefined;
  }

  /** Upserts an issue. streamId is the streams.id primary key, or null. */
  upsertIssue(fields: {
    number: number;
    streamId?: number | null;
    title?: string;
    severity?: string;
    state?: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO issues(number, stream_id, title, severity, state) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(number) DO UPDATE SET
           stream_id = coalesce(excluded.stream_id, stream_id),
           title = coalesce(excluded.title, title),
           severity = coalesce(excluded.severity, severity),
           state = coalesce(excluded.state, state)`,
      )
      .run(fields.number, fields.streamId ?? null, fields.title ?? null, fields.severity ?? null, fields.state ?? null);
  }

  getIssue(number: number): IssueRow | undefined {
    return this.db.prepare("SELECT * FROM issues WHERE number = ?").get(number) as IssueRow | undefined;
  }

  /** Upserts a PR. draft is stored as 0 or 1. body is stored truncated at 4000 chars. */
  upsertPr(fields: {
    number: number;
    issueNumber?: number | null;
    streamId?: number | null;
    branch?: string;
    headOid?: string;
    draft?: boolean;
    title?: string;
    body?: string;
    baseRef?: string;
    state?: string;
    mergedAt?: string;
    isDraft?: boolean;
    reviewDecision?: string;
    /** Logins of currently requested reviewers. Stored as a JSON array. */
    reviewRequests?: string[];
  }): void {
    this.db
      .prepare(
        `INSERT INTO prs(number, issue_number, stream_id, branch, head_oid, draft, title, body, base_ref, state, merged_at, is_draft, review_decision, review_requests)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(number) DO UPDATE SET
           issue_number = coalesce(excluded.issue_number, issue_number),
           stream_id = coalesce(excluded.stream_id, stream_id),
           branch = coalesce(excluded.branch, branch),
           head_oid = coalesce(excluded.head_oid, head_oid),
           draft = coalesce(excluded.draft, draft),
           title = coalesce(excluded.title, title),
           body = coalesce(excluded.body, body),
           base_ref = coalesce(excluded.base_ref, base_ref),
           state = coalesce(excluded.state, state),
           merged_at = coalesce(excluded.merged_at, merged_at),
           is_draft = coalesce(excluded.is_draft, is_draft),
           review_decision = coalesce(excluded.review_decision, review_decision),
           review_requests = coalesce(excluded.review_requests, review_requests)`,
      )
      .run(
        fields.number,
        fields.issueNumber ?? null,
        fields.streamId ?? null,
        fields.branch ?? null,
        fields.headOid ?? null,
        fields.draft === undefined ? null : fields.draft ? 1 : 0,
        fields.title ?? null,
        fields.body === undefined ? null : fields.body.slice(0, 4000),
        fields.baseRef ?? null,
        fields.state ?? null,
        fields.mergedAt ?? null,
        fields.isDraft === undefined ? null : fields.isDraft ? 1 : 0,
        fields.reviewDecision ?? null,
        fields.reviewRequests === undefined ? null : JSON.stringify(fields.reviewRequests),
      );
  }

  getPr(number: number): PrRow | undefined {
    return this.db.prepare("SELECT * FROM prs WHERE number = ?").get(number) as PrRow | undefined;
  }

  listPrs(): PrRow[] {
    return this.db.prepare("SELECT * FROM prs ORDER BY number").all() as unknown as PrRow[];
  }

  listIssues(): IssueRow[] {
    return this.db.prepare("SELECT * FROM issues ORDER BY number").all() as unknown as IssueRow[];
  }

  listStreams(): StreamRow[] {
    return this.db.prepare("SELECT * FROM streams ORDER BY name").all() as unknown as StreamRow[];
  }

  /**
   * Appends an event. Events are immutable and are the source of truth.
   * payload is stored as JSON.
   */
  appendEvent(input: EventInput): number {
    const result = this.db
      .prepare(
        "INSERT INTO events(ts, entity_kind, entity_id, kind, actor, run_id, payload) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        input.ts ?? Date.now(),
        input.entityKind,
        input.entityId,
        input.kind,
        input.actor ?? null,
        input.runId ?? null,
        input.payload ? JSON.stringify(input.payload) : null,
      );
    return Number(result.lastInsertRowid);
  }

  /** Returns events for one entity in timestamp order. */
  eventsFor(entityKind: string, entityId: string): EventRow[] {
    return this.db
      .prepare(
        "SELECT * FROM events WHERE entity_kind = ? AND entity_id = ? ORDER BY ts, id",
      )
      .all(entityKind, entityId) as unknown as EventRow[];
  }

  /** Latest event of a kind for an entity, or undefined. Used for watcher dedup. */
  latestEvent(entityKind: string, entityId: string, kind: string): EventRow | undefined {
    return this.db
      .prepare(
        `SELECT * FROM events
         WHERE entity_kind = ? AND entity_id = ? AND kind = ?
         ORDER BY ts DESC, id DESC LIMIT 1`,
      )
      .get(entityKind, entityId, kind) as EventRow | undefined;
  }

  /**
   * True when an event of this kind and dedupe key already exists for the
   * entity. The key is payload.dedupe. Backstop for same-poll duplicate
   * discovery. Returns false for null keys.
   */
  hasEvent(entityKind: string, entityId: string, kind: string, dedupe: string | null): boolean {
    if (!dedupe) return false;
    const row = this.db
      .prepare(
        `SELECT 1 FROM events
         WHERE entity_kind = ? AND entity_id = ? AND kind = ?
           AND json_extract(payload, '$.dedupe') = ?
         LIMIT 1`,
      )
      .get(entityKind, entityId, kind, dedupe);
    return row !== undefined;
  }

  /**
   * Applies a plan action. Creates the plan row on draft, then moves the
   * status and appends the matching event. Returns the plan row.
   */
  applyPlanAction(fields: {
    issueNumber: number;
    path?: string;
    action: keyof typeof PLAN_ACTIONS;
    actor?: string;
  }): PlanRow {
    const step = PLAN_ACTIONS[fields.action];
    if (!step) throw new Error(`unknown plan action: ${fields.action}`);
    const existing = this.db
      .prepare("SELECT * FROM plans WHERE issue_number = ? ORDER BY id DESC LIMIT 1")
      .get(fields.issueNumber) as PlanRow | undefined;
    let planId: number;
    if (!existing) {
      if (fields.action !== "draft") throw new Error(`no plan for issue ${fields.issueNumber}; draft first`);
      const result = this.db
        .prepare("INSERT INTO plans(issue_number, path, status) VALUES (?, ?, ?)")
        .run(fields.issueNumber, fields.path ?? null, "draft");
      planId = Number(result.lastInsertRowid);
    } else {
      planId = existing.id;
      this.db
        .prepare("UPDATE plans SET status = ?, path = coalesce(?, path) WHERE id = ?")
        .run(step.status, fields.path ?? null, planId);
    }
    this.appendEvent({
      entityKind: "plan",
      entityId: entityId("plan", fields.issueNumber),
      kind: step.event,
      actor: fields.actor,
      payload: { issueNumber: fields.issueNumber, path: fields.path ?? existing?.path, status: step.status },
    });
    return this.db.prepare("SELECT * FROM plans WHERE id = ?").get(planId) as unknown as PlanRow;
  }

  /**
   * True when the plan for an issue carries a user approval: a plan_approved
   * event whose actor is the user ('Shubhaankar-Sharma' or 'user'). Approvals
   * by factory actors (orchestrator, workers, agents) never count.
   */
  planUserApproved(issueNumber: number): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 FROM events
         WHERE entity_kind = 'plan' AND entity_id = ? AND kind = 'plan_approved'
           AND actor IN ('Shubhaankar-Sharma', 'user')
         LIMIT 1`,
      )
      .get(entityId("plan", issueNumber));
    return row !== undefined;
  }

  getPlan(issueNumber: number): PlanRow | undefined {
    return this.db
      .prepare("SELECT * FROM plans WHERE issue_number = ? ORDER BY id DESC LIMIT 1")
      .get(issueNumber) as PlanRow | undefined;
  }

  status(): StatusRow[] {
    return this.db.prepare("SELECT * FROM v_status ORDER BY entity_kind, entity_id").all() as unknown as StatusRow[];
  }

  openProblems(): ProblemRow[] {
    return this.db.prepare("SELECT * FROM v_open_problems ORDER BY ts").all() as unknown as ProblemRow[];
  }

  loopCounts(): LoopCountRow[] {
    return this.db.prepare("SELECT * FROM v_loop_counts").all() as unknown as LoopCountRow[];
  }

  stageSkills(): Array<{ stage: string; skill: string }> {
    return this.db.prepare("SELECT * FROM stage_skills ORDER BY stage").all() as Array<{
      stage: string;
      skill: string;
    }>;
  }

  /**
   * Severity queue. Open issues (not closed, not done, no merged PR) ordered
   * launch-blocker first, then any other severity, then unlabelled, then by
   * number. Escalated issues and issues with an open PR carry a blocked
   * reason instead of a queue slot.
   */
  nextIssues(): Array<{ number: number; severity: string | null; title: string | null; blocked: string | null }> {
    const escalated = new Set(
      this.openProblems()
        .filter((p) => p.kind === "escalated")
        .map((p) => p.entity_id),
    );
    const prs = this.listPrs();
    const rows: Array<{ number: number; severity: string | null; title: string | null; blocked: string | null }> = [];
    for (const issue of this.listIssues()) {
      const issueEntity = entityId("issue", issue.number);
      const last = this.latestEvent("issue", issueEntity, "state_changed");
      let status: string | null = null;
      if (last?.payload) {
        try {
          const p = JSON.parse(last.payload) as { status?: string; state?: string };
          status = p.status ?? p.state ?? null;
        } catch {
          status = null;
        }
      }
      if (status === "closed" || status === "done") continue;
      const issuePrs = prs.filter((p) => p.issue_number === issue.number);
      const openPr = issuePrs.find((p) => p.state === "open" || p.state === null);
      if (issuePrs.some((p) => p.state === "merged") && !openPr) continue;
      let blocked: string | null = null;
      if (escalated.has(issueEntity)) blocked = "escalated";
      else if (openPr) blocked = `PR #${openPr.number} open`;
      rows.push({ number: issue.number, severity: issue.severity, title: issue.title, blocked });
    }
    const rank = (s: string | null) => (s === "launch-blocker" ? 0 : s ? 1 : 2);
    return rows.sort((a, b) => rank(a.severity) - rank(b.severity) || a.number - b.number);
  }
}
