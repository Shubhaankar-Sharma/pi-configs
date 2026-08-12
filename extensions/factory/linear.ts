/**
 * One-way store -> Linear sync over the GraphQL API. Team SHU. Every tracked
 * GitHub issue maps to one Linear issue; every linked PR maps to a Linear
 * sub-issue under it. Dedupe rides on linear_links; per-entity content
 * hashes live in linear_meta, so a sync with no changes sends zero
 * mutations. Missing workflow states and labels are created once. PR stacks
 * become "blocks" relations, deduped. Never throws into callers: a missing
 * LINEAR_API_KEY returns null, a total API failure returns error set, and
 * per-entity failures are counted, not fatal.
 *
 * Rate discipline: sweep calls this once per sweep; the session poll calls it
 * at most once per poll and only when the watcher landed transitions.
 */

import { readFileSync } from "node:fs";
import { entityId, Store } from "./store.ts";
import type { FactoryConfig } from "./config.ts";
import { isBotLogin } from "./watcher.ts";

const ENDPOINT = "https://api.linear.app/graphql";
const TEAM_KEY = "SHU";

/** The user's GitHub login. Also the actor stamped on Linear read-back approvals. */
export const USER_LOGIN = "Shubhaankar-Sharma";

// 'Plan Approved' is never assigned by the sync: it exists so the user can
// move an issue into it by hand, which syncFromLinear reads back as a plan
// approval.
const REQUIRED_STATES: Array<{ name: string; color: string; type: string }> = [
  { name: "Plan Approved", color: "#2d9bf0", type: "started" },
  { name: "Code: My Review", color: "#bb87fc", type: "started" },
  { name: "Code: Team Review", color: "#f2994a", type: "started" },
  { name: "Changes Requested", color: "#eb5757", type: "started" },
  { name: "Ready to Merge", color: "#27ae60", type: "started" },
  { name: "Canceled", color: "#95a2b3", type: "canceled" },
];
const STATE_ORDER = [
  "Backlog",
  "Todo",
  "In Progress",
  "Code: My Review",
  "Changes Requested",
  "Code: Team Review",
  "Ready to Merge",
  "Done",
  "Canceled",
] as const;
type StateName = (typeof STATE_ORDER)[number];
const RANK = new Map(STATE_ORDER.map((s, i) => [s, i]));

const SUBSYSTEMS = new Set([
  "router", "schema", "ingest", "authimport", "onlineddl", "sidecar", "schemadiff",
  "eventstreamer", "dbmigrator", "adminpool", "tablemigrator", "evalengine", "bootstrap", "pg/datetime",
]);

export interface LinearSyncResult {
  statesCreated: string[];
  labelsCreated: string[];
  created: string[];
  updated: string[];
  relations: number;
  attachments: number;
  mutations: number;
  failed: number;
  error?: string;
}

interface TeamData {
  id: string;
  states: Map<string, string>;
  labels: Map<string, string>;
  positions: Map<string, number>;
}

interface DesiredEntity {
  title: string;
  description: string;
  state: StateName;
  /** Linear priority: 1 urgent, 2 high, 3 medium, 4 low. */
  priority: number;
  labels: string[];
  attachments: Array<{ title: string; url: string }>;
}

interface Snapshot {
  hash: string;
  title: string;
  description: string;
  state: string;
  priority?: number;
  labels: string[];
  attachments: string[];
}

async function gql(apiKey: string, query: string, variables: Record<string, unknown>): Promise<Record<string, unknown>> {
  const res = await fetch(ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: apiKey },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`linear api returned ${res.status}`);
  const body = (await res.json()) as { data?: Record<string, unknown>; errors?: unknown };
  if (!body.data) throw new Error(`linear api errors: ${JSON.stringify(body.errors ?? [])}`);
  return body.data;
}

function metaGet(store: Store, key: string): string | null {
  const row = store.db.prepare("SELECT value FROM linear_meta WHERE key = ?").get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

function metaSet(store: Store, key: string, value: string): void {
  store.db.prepare("INSERT INTO linear_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
}

function getLink(store: Store, entity: string): { linear_id: string; linear_identifier: string } | undefined {
  return store.db.prepare("SELECT linear_id, linear_identifier FROM linear_links WHERE entity_id = ?").get(entity) as
    | { linear_id: string; linear_identifier: string }
    | undefined;
}

function hashOf(text: string): string {
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = (h * 33) ^ text.charCodeAt(i);
  return (h >>> 0).toString(36);
}

function readSnapshot(store: Store, entity: string): Snapshot | null {
  const raw = metaGet(store, `sync:${entity}`);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<Snapshot>;
    return typeof parsed.hash === "string" ? (parsed as Snapshot) : null;
  } catch {
    return null;
  }
}

/** Team id, workflow states, and labels. One query per sync; ids cached in linear_meta. */
async function loadTeam(store: Store, apiKey: string): Promise<TeamData> {
  const data = await gql(
    apiKey,
    `query ($key: String!) { teams(filter: { key: { eq: $key } }) { nodes { id states { nodes { id name type position } } labels { nodes { id name } } } } }`,
    { key: TEAM_KEY },
  );
  const nodes = (data.teams as { nodes?: Array<{ id: string; states?: { nodes?: Array<{ id: string; name: string; position?: number }> }; labels?: { nodes?: Array<{ id: string; name: string }> } }> }).nodes ?? [];
  const team = nodes[0];
  if (!team) throw new Error(`linear team ${TEAM_KEY} not found`);
  const result: TeamData = {
    id: team.id,
    states: new Map((team.states?.nodes ?? []).map((s) => [s.name, s.id])),
    labels: new Map((team.labels?.nodes ?? []).map((l) => [l.name, l.id])),
    positions: new Map((team.states?.nodes ?? []).map((s) => [s.name, s.position ?? 0])),
  };
  metaSet(store, "teamId", team.id);
  metaSet(store, "states", JSON.stringify(Object.fromEntries(result.states)));
  return result;
}

/** Creates the factory workflow states when missing. Ids cached via the team map. */
async function ensureStates(store: Store, apiKey: string, team: TeamData, result: LinearSyncResult): Promise<void> {
  const inProgress = team.positions.get("In Progress") ?? 1;
  let offset = 1;
  for (const { name, color, type } of REQUIRED_STATES) {
    if (team.states.has(name)) continue;
    const data = await gql(
      apiKey,
      `mutation ($input: WorkflowStateCreateInput!) { workflowStateCreate(input: $input) { success workflowState { id } } }`,
      { input: { teamId: team.id, name, type, color, position: inProgress + offset } },
    );
    const created = (data.workflowStateCreate as { workflowState?: { id: string } }).workflowState;
    if (!created) throw new Error(`workflowStateCreate returned no state for ${name}`);
    team.states.set(name, created.id);
    result.statesCreated.push(name);
    result.mutations++;
    offset++;
  }
  metaSet(store, "states", JSON.stringify(Object.fromEntries(team.states)));
}

/** Label id by name, creating the label once when missing. */
async function ensureLabel(apiKey: string, team: TeamData, name: string, result: LinearSyncResult): Promise<string> {
  const existing = team.labels.get(name);
  if (existing) return existing;
  const data = await gql(
    apiKey,
    `mutation ($input: IssueLabelCreateInput!) { issueLabelCreate(input: $input) { success issueLabel { id } } }`,
    { input: { teamId: team.id, name } },
  );
  const created = (data.issueLabelCreate as { issueLabel?: { id: string } }).issueLabel;
  if (!created) throw new Error(`issueLabelCreate returned no label for ${name}`);
  team.labels.set(name, created.id);
  result.labelsCreated.push(name);
  result.mutations++;
  return created.id;
}

function latestSummary(store: Store, entities: string[]): string | null {
  if (entities.length === 0) return null;
  const marks = entities.map(() => "?").join(",");
  const row = store.db
    .prepare(
      `SELECT payload FROM events
       WHERE entity_id IN (${marks}) AND kind IN ('reported', 'review_verdict')
       ORDER BY ts DESC, id DESC LIMIT 1`,
    )
    .get(...entities) as { payload: string | null } | undefined;
  if (!row?.payload) return null;
  try {
    const p = JSON.parse(row.payload) as { summary?: string };
    return p.summary ? p.summary.slice(0, 300) : null;
  } catch {
    return null;
  }
}

function agentAttachments(store: Store, entities: string[]): Array<{ title: string; url: string }> {
  const out: Array<{ title: string; url: string }> = [];
  const seen = new Set<string>();
  for (const entity of entities) {
    const rows = store.db
      .prepare("SELECT DISTINCT json_extract(payload, '$.agentId') AS agentId FROM events WHERE entity_id = ? AND json_extract(payload, '$.agentId') IS NOT NULL")
      .all(entity) as Array<{ agentId: string }>;
    for (const r of rows) {
      if (seen.has(r.agentId)) continue;
      seen.add(r.agentId);
      out.push({ title: `Cursor agent ${r.agentId}`, url: `https://cursor.com/agents/${r.agentId}` });
    }
  }
  return out;
}

function latestHumanChangesOpen(store: Store, prEntity: string): boolean {
  const last = store.latestEvent("pr", prEntity, "human_review");
  if (!last?.payload) return false;
  try {
    const p = JSON.parse(last.payload) as { verdict?: string };
    if (p.verdict !== "CHANGES_REQUESTED") return false;
  } catch {
    return false;
  }
  const later = store.db
    .prepare(
      `SELECT 1 FROM events
       WHERE entity_kind = 'pr' AND entity_id = ? AND kind IN ('verified', 'steered') AND (ts, id) > (?, ?)
       LIMIT 1`,
    )
    .get(prEntity, last.ts, last.id);
  return later === undefined;
}

function ciGreen(store: Store, prEntity: string): boolean {
  const red = store.latestEvent("pr", prEntity, "ci_red");
  const green = store.latestEvent("pr", prEntity, "ci_green");
  return !!green && (!red || green.ts > red.ts || (green.ts === red.ts && green.id > red.id));
}

/**
 * True when a non-bot human other than the user has engaged with the PR:
 * a recorded human_review from them, or a pending review request. The user
 * and bot logins (codex, cursor, bugbot, *[bot]) never count.
 */
function teamReviewSignal(store: Store, prEntity: string, reviewRequests: string | null): boolean {
  const isTeammate = (login: string) => login !== "" && login.toLowerCase() !== USER_LOGIN.toLowerCase() && !isBotLogin(login);
  const reviews = store.db
    .prepare("SELECT actor, payload, ts FROM events WHERE entity_kind = 'pr' AND entity_id = ? AND kind = 'human_review'")
    .all(prEntity) as Array<{ actor: string | null; payload: string | null; ts: number }>;
  // A teammate holds the ball only while the review is unaddressed. A later
  // verified or steered event answers it and returns the PR to the user.
  const answered = store.db
    .prepare(
      "SELECT max(ts) AS ts FROM events WHERE entity_kind = 'pr' AND entity_id = ? AND kind IN ('verified', 'steered')",
    )
    .get(prEntity) as { ts: number | null } | undefined;
  const lastAnswer = answered?.ts ?? 0;
  for (const r of reviews) {
    let login = r.actor ?? "";
    if (!login && r.payload) {
      try {
        login = (JSON.parse(r.payload) as { reviewer?: string }).reviewer ?? "";
      } catch {
        login = "";
      }
    }
    if (isTeammate(login) && r.ts > lastAnswer) return true;
  }
  if (reviewRequests) {
    try {
      for (const login of JSON.parse(reviewRequests) as string[]) {
        if (isTeammate(login)) return true;
      }
    } catch {
      // malformed json; treat as no requests
    }
  }
  return false;
}

/**
 * PR state from GitHub facts, top-down: merged -> Done; closed unmerged
 * -> Canceled (discarded work, never Done); a non-draft with a teammate
 * engaged -> Code: Team Review; an open human CHANGES_REQUESTED ->
 * Changes Requested; a draft is work in flight -> In Progress; non-draft
 * with green ci and no open review -> Ready to Merge; else
 * Code: My Review.
 */
function prState(
  store: Store,
  pr: { number: number; state: string | null; is_draft: number | null; review_requests: string | null },
): StateName {
  if (pr.state === "merged") return "Done";
  if (pr.state === "closed") return "Canceled";
  const draft = pr.is_draft === null ? true : pr.is_draft === 1;
  const prEntity = entityId("pr", pr.number);
  if (!draft && teamReviewSignal(store, prEntity, pr.review_requests)) return "Code: Team Review";
  if (!draft && latestHumanChangesOpen(store, prEntity)) return "Changes Requested";
  if (draft) return "In Progress";
  if (ciGreen(store, prEntity)) return "Ready to Merge";
  return "Code: My Review";
}

/**
 * Linear priority from the triage severity class: SEC, SEC-adjacent, and
 * DL are urgent (1); every AV variant plus WR silent/auth/safety is high
 * (2); other WR and LEAK are medium (3); DX and LATENT are low (4); an
 * unknown class defaults to medium. The launch-blocker label raises the
 * result one step, never below 1.
 */
export function priorityFor(severityClass: string | null, launchBlocker: boolean): number {
  const s = (severityClass ?? "").trim().toUpperCase();
  let p: number;
  if (s.startsWith("SEC") || s.startsWith("DL")) p = 1;
  else if (s.startsWith("AV") || /^WR\b.*\b(SILENT|AUTH|SAFETY)\b/.test(s)) p = 2;
  else if (s.startsWith("WR") || s.startsWith("LEAK")) p = 3;
  else if (s.startsWith("DX") || s.startsWith("LATENT")) p = 4;
  else p = 3;
  return launchBlocker ? Math.max(1, p - 1) : p;
}

/**
 * Severity class per GitHub issue number, parsed from the triage table in
 * factory/triage.md (path overridable via FACTORY_TRIAGE_PATH). A missing
 * file is an empty map, never an error.
 */
function triageSeverities(): Map<number, string> {
  const path = process.env.FACTORY_TRIAGE_PATH ?? "factory/triage.md";
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return new Map();
  }
  const map = new Map<number, string>();
  for (const line of text.split("\n")) {
    const m = /^\|\s*(\d+)\s*\|[^|]*\|\s*([^|]+?)\s*\|/.exec(line);
    if (m) map.set(Number(m[1]), m[2]);
  }
  return map;
}

function subsystemLabel(title: string | null): string | null {
  if (!title) return null;
  const colon = title.indexOf(":");
  if (colon <= 0) return null;
  const token = title.slice(0, colon).trim().toLowerCase();
  return SUBSYSTEMS.has(token) ? token : null;
}

/**
 * Issue state, top-down. Done is provable from GitHub state only: the
 * GitHub issue is closed (issues.state, synced from the tracker), or every
 * linked PR is merged with at least one PR. Event payloads never prove
 * Done: a backfilled status-done event meant "fix loops finished", not
 * "shipped". With live PRs the issue shows the least-advanced live
 * sub-issue state. Otherwise the issue is real work awaiting a fresh plan:
 * escalated -> Backlog, else Todo.
 */
function issueState(
  store: Store,
  issue: { number: number; state: string | null },
  subStates: StateName[],
): { state: StateName; escalated: boolean } {
  const issueEntity = entityId("issue", issue.number);
  if (issue.state === "closed") return { state: "Done", escalated: false };
  const prs = store.listPrs().filter((p) => p.issue_number === issue.number);
  if (prs.length > 0 && prs.every((p) => p.state === "merged")) return { state: "Done", escalated: false };
  if (subStates.length > 0) {
    const min = Math.min(...subStates.map((s) => RANK.get(s) ?? 0));
    return { state: STATE_ORDER[min], escalated: false };
  }
  const escalated = store.openProblems().some((p) => p.kind === "escalated" && p.entity_id === issueEntity);
  return { state: escalated ? "Backlog" : "Todo", escalated };
}

function issueDesired(
  store: Store,
  cfg: FactoryConfig,
  issue: { number: number; title: string | null; severity: string | null; state: string | null },
  subStates: StateName[],
  priority: number,
): DesiredEntity {
  const { state, escalated } = issueState(store, issue, subStates);
  const prs = store.listPrs().filter((p) => p.issue_number === issue.number);
  const summary = latestSummary(store, [entityId("issue", issue.number), ...prs.map((p) => entityId("pr", p.number))]);
  const description = [
    cfg.repo ? `GitHub: https://github.com/${cfg.repo}/issues/${issue.number}` : `GitHub issue #${issue.number}`,
    issue.severity ? `Severity: ${issue.severity}` : null,
    summary ? `Latest: ${summary}` : null,
  ]
    .filter(Boolean)
    .join("\n");
  const labels: string[] = [];
  const sub = subsystemLabel(issue.title);
  if (sub) labels.push(sub);
  if (issue.severity === "launch-blocker") labels.push("launch-blocker");
  if (escalated) labels.push("escalated");
  return { title: `[#${issue.number}] ${issue.title ?? "untitled"}`, description, state, priority, labels, attachments: [] };
}

function prDesired(
  store: Store,
  cfg: FactoryConfig,
  pr: {
    number: number;
    title: string | null;
    branch: string | null;
    base_ref: string | null;
    issue_number: number | null;
    state: string | null;
    is_draft: number | null;
    review_requests: string | null;
  },
  priority: number,
): DesiredEntity {
  const prEntity = entityId("pr", pr.number);
  const description = [
    cfg.repo ? `PR: https://github.com/${cfg.repo}/pull/${pr.number}` : `PR #${pr.number}`,
    `Branch: ${pr.branch ?? "?"}`,
    `Base: ${pr.base_ref ?? "?"}`,
  ].join("\n");
  const attachments: Array<{ title: string; url: string }> = [];
  if (cfg.repo) attachments.push({ title: `PR #${pr.number}`, url: `https://github.com/${cfg.repo}/pull/${pr.number}` });
  const entities = [prEntity, ...(pr.issue_number !== null ? [entityId("issue", pr.issue_number)] : [])];
  attachments.push(...agentAttachments(store, entities));
  return {
    title: `[PR #${pr.number}] ${pr.title ?? "untitled"}`,
    description,
    state: prState(store, pr),
    priority,
    labels: [],
    attachments,
  };
}

/** Creates or updates one Linear issue from the desired state. Mutations only on drift. */
async function syncEntity(
  store: Store,
  apiKey: string,
  team: TeamData,
  entity: string,
  want: DesiredEntity,
  parentLinearId: string | null,
  result: LinearSyncResult,
): Promise<{ linearId: string; identifier: string }> {
  const labelIds: string[] = [];
  for (const name of want.labels) {
    labelIds.push(await ensureLabel(apiKey, team, name, result));
  }
  const stateId = team.states.get(want.state);
  if (!stateId) throw new Error(`linear workflow state missing: ${want.state}`);

  const link = getLink(store, entity);
  const snapshot = readSnapshot(store, entity);
  const hash = hashOf(JSON.stringify({ ...want, attachments: want.attachments.map((a) => a.url).sort(), parent: parentLinearId }));
  if (link && snapshot?.hash === hash) {
    return { linearId: link.linear_id, identifier: link.linear_identifier };
  }

  let linearId: string;
  let identifier: string;
  if (!link) {
    const data = await gql(
      apiKey,
      `mutation ($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { id identifier } } }`,
      {
        input: {
          teamId: team.id,
          title: want.title,
          description: want.description,
          stateId,
          priority: want.priority,
          ...(labelIds.length > 0 ? { labelIds } : {}),
          ...(parentLinearId ? { parentId: parentLinearId } : {}),
        },
      },
    );
    const created = (data.issueCreate as { issue?: { id: string; identifier: string } }).issue;
    if (!created) throw new Error("issueCreate returned no issue");
    linearId = created.id;
    identifier = created.identifier;
    store.db.prepare("INSERT INTO linear_links(entity_id, linear_id, linear_identifier) VALUES (?, ?, ?)").run(entity, linearId, identifier);
    result.created.push(identifier);
    result.mutations++;
  } else {
    linearId = link.linear_id;
    identifier = link.linear_identifier;
    const input: Record<string, unknown> = {};
    if (snapshot?.title !== want.title) input.title = want.title;
    if (snapshot?.description !== want.description) input.description = want.description;
    if (snapshot?.state !== want.state) input.stateId = stateId;
    if (snapshot?.priority !== want.priority) input.priority = want.priority;
    if (Object.keys(input).length > 0) {
      await gql(apiKey, `mutation ($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success } }`, {
        id: linearId,
        input,
      });
      result.updated.push(identifier);
      result.mutations++;
    }
    const appliedLabels = new Set(snapshot?.labels ?? []);
    for (let i = 0; i < want.labels.length; i++) {
      if (appliedLabels.has(want.labels[i])) continue;
      await gql(apiKey, `mutation ($id: String!, $labelId: String!) { issueAddLabel(id: $id, labelId: $labelId) { success } }`, {
        id: linearId,
        labelId: labelIds[i],
      });
      result.mutations++;
    }
  }

  const appliedAttachments = new Set(link ? (snapshot?.attachments ?? []) : []);
  for (const att of want.attachments) {
    if (appliedAttachments.has(att.url)) continue;
    await gql(apiKey, `mutation ($input: AttachmentCreateInput!) { attachmentCreate(input: $input) { success } }`, {
      input: { issueId: linearId, title: att.title, url: att.url },
    });
    result.attachments++;
    result.mutations++;
  }

  const next: Snapshot = {
    hash,
    title: want.title,
    description: want.description,
    state: want.state,
    priority: want.priority,
    labels: want.labels,
    attachments: want.attachments.map((a) => a.url),
  };
  metaSet(store, `sync:${entity}`, JSON.stringify(next));
  return { linearId, identifier };
}

/**
 * Syncs every tracked issue and linked PR to Linear. Returns null when
 * LINEAR_API_KEY is absent. One team query per sync; everything else is a
 * mutation on drift only.
 */
export async function syncLinear(store: Store, cfg: FactoryConfig): Promise<LinearSyncResult | null> {
  const apiKey = process.env.LINEAR_API_KEY;
  if (!apiKey) return null;
  const result: LinearSyncResult = { statesCreated: [], labelsCreated: [], created: [], updated: [], relations: 0, attachments: 0, mutations: 0, failed: 0 };

  let team: TeamData;
  try {
    team = await loadTeam(store, apiKey);
    await ensureStates(store, apiKey, team, result);
  } catch (err) {
    return { ...result, error: err instanceof Error ? err.message : String(err) };
  }

  const prs = store.listPrs();
  const triage = triageSeverities();
  for (const issue of store.listIssues()) {
    try {
      // Priority is per issue; sub-issue (PR) rows inherit it. Only live
      // PRs drive the parent state: merged and closed-unmerged PRs are
      // settled and never pull the parent into Done or Canceled.
      const priority = priorityFor(triage.get(issue.number) ?? null, issue.severity === "launch-blocker");
      const issuePrs = prs.filter((p) => p.issue_number === issue.number);
      const livePrs = issuePrs.filter((p) => p.state !== "merged" && p.state !== "closed");
      const subStates = livePrs.map((p) => prState(store, p));
      const parent = await syncEntity(
        store,
        apiKey,
        team,
        entityId("issue", issue.number),
        issueDesired(store, cfg, issue, subStates, priority),
        null,
        result,
      );
      for (const pr of issuePrs) {
        try {
          await syncEntity(store, apiKey, team, entityId("pr", pr.number), prDesired(store, cfg, pr, priority), parent.linearId, result);
        } catch {
          result.failed++;
        }
      }
    } catch {
      result.failed++;
    }
  }

  // Stack relations: PR A blocked by PR B when A.base_ref is B's branch.
  for (const a of prs) {
    if (!a.base_ref) continue;
    const b = prs.find((p) => p.branch === a.base_ref && p.number !== a.number);
    if (!b) continue;
    const linkA = getLink(store, entityId("pr", a.number));
    const linkB = getLink(store, entityId("pr", b.number));
    if (!linkA || !linkB) continue;
    const relKey = `rel:${a.number}:${b.number}`;
    if (metaGet(store, relKey)) continue;
    try {
      await gql(
        apiKey,
        `mutation ($input: IssueRelationCreateInput!) { issueRelationCreate(input: $input) { success } }`,
        { input: { issueId: linkB.linear_id, relatedIssueId: linkA.linear_id, type: "blocks" } },
      );
      metaSet(store, relKey, "1");
      result.relations++;
      result.mutations++;
    } catch {
      result.failed++;
    }
  }

  // The old generic 'In Review' state must end up empty: nothing maps to it
  // anymore. Archive it once, after remapping, when the API allows. On
  // failure leave it empty and never retry; it is simply never assigned.
  const inReviewId = team.states.get("In Review");
  if (inReviewId && !metaGet(store, "archived:In Review")) {
    try {
      await gql(apiKey, `mutation ($id: String!) { workflowStateArchive(id: $id) { success } }`, { id: inReviewId });
      metaSet(store, "archived:In Review", "yes");
      result.mutations++;
    } catch {
      metaSet(store, "archived:In Review", "failed");
    }
  }

  return result;
}

export interface LinearReadbackResult {
  /** Linear identifiers whose in-place approval landed as a plan_approved event. */
  approved: string[];
  error?: string;
}

/**
 * Reads team SHU issues back from Linear so the user can approve plans in
 * place: any factory-linked issue sitting in 'Plan Approved' whose store
 * has no user plan_approved event gets one, with actor USER_LOGIN and
 * payload {source: 'linear', linearIdentifier}. One GraphQL query per
 * call. Idempotent: a landed approval is never appended again. Returns
 * null when LINEAR_API_KEY is absent; API failure returns an error field.
 */
export async function syncFromLinear(store: Store): Promise<LinearReadbackResult | null> {
  const apiKey = process.env.LINEAR_API_KEY;
  if (!apiKey) return null;
  const result: LinearReadbackResult = { approved: [] };
  let data: Record<string, unknown>;
  try {
    data = await gql(
      apiKey,
      // 90 per page: Linear rejects 100+ here on query complexity.
      `query ($key: String!) { teams(filter: { key: { eq: $key } }) { nodes { issues(first: 90) { nodes { identifier state { name } } } } } }`,
      { key: TEAM_KEY },
    );
  } catch (err) {
    return { ...result, error: err instanceof Error ? err.message : String(err) };
  }
  const teams = (data.teams as { nodes?: Array<{ issues?: { nodes?: Array<{ identifier: string; state?: { name: string } | null }> } }> }).nodes ?? [];
  const stateByIdentifier = new Map((teams[0]?.issues?.nodes ?? []).map((i) => [i.identifier, i.state?.name ?? ""]));
  const links = store.db
    .prepare("SELECT entity_id, linear_identifier FROM linear_links WHERE entity_id LIKE 'issue:%'")
    .all() as Array<{ entity_id: string; linear_identifier: string }>;
  for (const link of links) {
    if (stateByIdentifier.get(link.linear_identifier) !== "Plan Approved") continue;
    const issueNumber = Number(link.entity_id.slice("issue:".length));
    if (!Number.isInteger(issueNumber)) continue;
    if (store.planUserApproved(issueNumber)) continue;
    store.appendEvent({
      entityKind: "plan",
      entityId: entityId("plan", issueNumber),
      kind: "plan_approved",
      actor: USER_LOGIN,
      payload: { source: "linear", linearIdentifier: link.linear_identifier },
    });
    store.db.prepare("UPDATE plans SET status = 'approved' WHERE issue_number = ? AND status != 'approved'").run(issueNumber);
    result.approved.push(link.linear_identifier);
  }
  return result;
}
