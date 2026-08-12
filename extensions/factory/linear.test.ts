/**
 * Tests for linear.ts: state creation once, 'In Review' archived once, the
 * state mapping matrix with the plan gate, user-vs-factory plan approval,
 * Linear read-back, one-time plan comments (file, missing file,
 * reconstructed), team-vs-my review with bots excluded, idempotency.
 * fetch is stubbed globally; the stub records every query and answers by
 * shape.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, entityId } from "./store.ts";
import { syncLinear, syncFromLinear, priorityFor, USER_LOGIN, type LinearSyncResult } from "./linear.ts";
import type { FactoryConfig } from "./config.ts";

function memStore(): Store {
  return new Store(":memory:");
}

const CFG: FactoryConfig = { trackerIssues: [], repo: "acme/widgets", pollSeconds: 60 };

interface GqlCall {
  query: string;
  variables: Record<string, unknown>;
}

interface FakeLinear {
  calls: GqlCall[];
  mutations: () => GqlCall[];
  of: (name: string) => GqlCall[];
  install: () => void;
  restore: () => void;
  states: Array<{ id: string; name: string; type: string; position: number }>;
  labels: Array<{ id: string; name: string }>;
  issues: Array<{ identifier: string; state: { name: string } }>;
}

const BASE_STATES = [
  { id: "st-backlog", name: "Backlog", type: "backlog", position: 0 },
  { id: "st-todo", name: "Todo", type: "unstarted", position: 1 },
  { id: "st-progress", name: "In Progress", type: "started", position: 2 },
  { id: "st-in-review", name: "In Review", type: "started", position: 3 },
  { id: "st-done", name: "Done", type: "completed", position: 4 },
];

const NEW_STATES = ["Plan Approved", "Code: My Review", "Code: Team Review", "Changes Requested", "Ready to Merge", "Canceled"];

/** Live PR row for the mapping tests: open, non-draft, no requests. */
function livePr(store: Store, number: number, issueNumber: number): void {
  store.upsertPr({ number, issueNumber, branch: `factory/${issueNumber}-x`, state: "open", isDraft: false });
}

function stateId(name: string): string {
  return `st-${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
}

function fakeLinear(): FakeLinear {
  const calls: GqlCall[] = [];
  const origFetch = globalThis.fetch;
  const savedKey = process.env.LINEAR_API_KEY;
  process.env.LINEAR_API_KEY = "lin-test-key";
  let created = 0;
  const fake: FakeLinear = {
    calls,
    mutations: () => calls.filter((c) => c.query.includes("mutation")),
    of: (name) => calls.filter((c) => c.query.includes(name)),
    states: BASE_STATES.map((s) => ({ ...s })),
    labels: [],
    issues: [],
    install() {
      globalThis.fetch = (async (_input: unknown, init?: { body?: string }) => {
        const { query, variables } = JSON.parse(init?.body ?? "{}") as { query: string; variables: Record<string, unknown> };
        calls.push({ query, variables });
        const respond = (data: unknown) => new Response(JSON.stringify({ data }), { status: 200 });
        if (query.includes("teams(")) {
          return respond({
            teams: {
              nodes: [
                {
                  id: "team-shu",
                  states: { nodes: fake.states },
                  labels: { nodes: fake.labels },
                  issues: { nodes: fake.issues },
                },
              ],
            },
          });
        }
        if (query.includes("workflowStateCreate")) {
          const input = variables.input as { name: string; type: string; position: number };
          const state = { id: stateId(input.name), name: input.name, type: input.type, position: input.position };
          fake.states.push(state);
          return respond({ workflowStateCreate: { success: true, workflowState: { id: state.id } } });
        }
        if (query.includes("workflowStateArchive")) {
          const id = variables.id as string;
          fake.states = fake.states.filter((s) => s.id !== id);
          return respond({ workflowStateArchive: { success: true } });
        }
        if (query.includes("issueLabelCreate")) {
          const input = variables.input as { name: string };
          const label = { id: `lbl-${input.name}`, name: input.name };
          fake.labels.push(label);
          return respond({ issueLabelCreate: { success: true, issueLabel: { id: label.id } } });
        }
        if (query.includes("issueRelationCreate")) return respond({ issueRelationCreate: { success: true } });
        if (query.includes("issueCreate")) {
          created++;
          return respond({ issueCreate: { success: true, issue: { id: `lin-${created}`, identifier: `SHU-${100 + created}` } } });
        }
        if (query.includes("issueUpdate")) return respond({ issueUpdate: { success: true } });
        if (query.includes("issueAddLabel")) return respond({ issueAddLabel: { success: true } });
        if (query.includes("attachmentCreate")) return respond({ attachmentCreate: { success: true } });
        if (query.includes("commentCreate")) return respond({ commentCreate: { success: true } });
        throw new Error(`unexpected query: ${query.slice(0, 80)}`);
      }) as typeof fetch;
    },
    restore() {
      globalThis.fetch = origFetch;
      if (savedKey === undefined) delete process.env.LINEAR_API_KEY;
      else process.env.LINEAR_API_KEY = savedKey;
    },
  };
  return fake;
}

async function synced(store: Store, fake: FakeLinear, cfg: FactoryConfig = CFG): Promise<LinearSyncResult> {
  const result = await syncLinear(store, cfg);
  assert.ok(result, "key is set by the fake");
  return result;
}

test("linear: missing workflow states created once, 'In Review' archived once, cached", async () => {
  const store = memStore();
  store.upsertIssue({ number: 4376, title: "router: fan-out", severity: "launch-blocker" });
  const fake = fakeLinear();
  fake.install();
  try {
    const first = await synced(store, fake);
    assert.deepEqual(first.statesCreated.sort(), [...NEW_STATES].sort());
    assert.deepEqual(first.labelsCreated.sort(), ["launch-blocker", "router"]);
    const stateInputs = fake.of("workflowStateCreate").map((c) => c.variables.input as { name: string; type: string; position: number });
    assert.ok(stateInputs.every((i) => i.position > 2), "created after In Progress");
    assert.ok(
      stateInputs.every((i) => (i.name === "Canceled" ? i.type === "canceled" : i.type === "started")),
      "review states are started, Canceled is canceled",
    );
    assert.equal(fake.of("workflowStateArchive").length, 1);
    assert.equal(fake.of("workflowStateArchive")[0].variables.id, "st-in-review");
    // State ids are cached in linear_meta.
    const cached = JSON.parse(
      (store.db.prepare("SELECT value FROM linear_meta WHERE key = 'states'").get() as { value: string }).value,
    ) as Record<string, string>;
    for (const name of [...NEW_STATES, "Backlog", "Todo", "In Progress", "Done"]) assert.ok(cached[name], `cached ${name}`);

    // Cache check: the second sync creates nothing and sends zero mutations.
    const second = await synced(store, fake);
    assert.equal(second.mutations, 0);
    assert.equal(fake.of("workflowStateCreate").length, NEW_STATES.length);
    assert.equal(fake.of("workflowStateArchive").length, 1);
    assert.equal(fake.of("issueLabelCreate").length, 2);
    // Team query still runs (one per sync), and it is not a mutation.
    assert.equal(fake.of("teams(").length, 2);
  } finally {
    fake.restore();
  }
  store.close();
});

test("linear: issue with PR creates parent plus sub-issue with attachments, deduped", async () => {
  const store = memStore();
  store.upsertIssue({ number: 4077, title: "schema: double charge" });
  store.upsertPr({ number: 300, issueNumber: 4077, branch: "factory/4077-fix", baseRef: "main", title: "fix it", state: "open", isDraft: true });
  store.appendEvent({
    entityKind: "pr",
    entityId: entityId("pr", 300),
    kind: "dispatched",
    runId: "bc-1",
    payload: { backend: "cursor", runId: "bc-1", agentId: "bc-1" },
  });
  const fake = fakeLinear();
  fake.install();
  try {
    const first = await synced(store, fake);
    assert.deepEqual(first.created, ["SHU-101", "SHU-102"]);
    const creates = fake.of("issueCreate");
    const sub = creates.find((c) => String((c.variables.input as { title: string }).title).startsWith("[PR #300]"))!;
    assert.equal((sub.variables.input as { parentId: string }).parentId, "lin-1");
    assert.match(String((sub.variables.input as { description: string }).description), /pull\/300/);
    assert.match(String((sub.variables.input as { description: string }).description), /base.*main|Base: main/i);
    const attachUrls = fake.of("attachmentCreate").map((c) => (c.variables.input as { url: string }).url);
    assert.ok(attachUrls.includes("https://github.com/acme/widgets/pull/300"));
    assert.ok(attachUrls.includes("https://cursor.com/agents/bc-1"));

    const second = await synced(store, fake);
    assert.equal(second.mutations, 0);
  } finally {
    fake.restore();
  }
  store.close();
});

test("linear: stack relation created once when base_ref is another PR's branch", async () => {
  const store = memStore();
  store.upsertIssue({ number: 1, title: "schema: parent" });
  store.upsertIssue({ number: 2, title: "router: child" });
  store.upsertPr({ number: 10, issueNumber: 1, branch: "factory/1-parent", baseRef: "main", state: "open", isDraft: true });
  store.upsertPr({ number: 11, issueNumber: 2, branch: "factory/2-child", baseRef: "factory/1-parent", state: "open", isDraft: true });
  const fake = fakeLinear();
  fake.install();
  try {
    const first = await synced(store, fake);
    assert.equal(first.relations, 1);
    const rel = fake.of("issueRelationCreate")[0].variables.input as { issueId: string; relatedIssueId: string; type: string };
    // PR 10's sub-issue blocks PR 11's sub-issue.
    const link10 = store.db.prepare("SELECT linear_id FROM linear_links WHERE entity_id = 'pr:10'").get() as { linear_id: string };
    const link11 = store.db.prepare("SELECT linear_id FROM linear_links WHERE entity_id = 'pr:11'").get() as { linear_id: string };
    assert.equal(rel.issueId, link10.linear_id);
    assert.equal(rel.relatedIssueId, link11.linear_id);
    assert.equal(rel.type, "blocks");

    const second = await synced(store, fake);
    assert.equal(second.relations, 0);
    assert.equal(second.mutations, 0);
  } finally {
    fake.restore();
  }
  store.close();
});

test("linear: state mapping matrix", async () => {
  const store = memStore();
  // Done: merged PR.
  store.upsertIssue({ number: 1, title: "schema: done" });
  store.upsertPr({ number: 101, issueNumber: 1, branch: "factory/1-x", state: "merged", isDraft: false });
  // Done: GitHub issue closed. Never from an event payload.
  store.upsertIssue({ number: 12, title: "closed on github", state: "closed" });
  // Regression: a reconstructed status-done event with an open PR is NOT Done.
  store.upsertIssue({ number: 13, title: "backfilled done" });
  livePr(store, 113, 13);
  store.appendEvent({ entityKind: "issue", entityId: entityId("issue", 13), kind: "state_changed", payload: { status: "done", reconstructed: true } });
  // Canceled: closed unmerged PR; the parent bug stays open work (Todo).
  store.upsertIssue({ number: 19, title: "schema: discarded" });
  store.upsertPr({ number: 119, issueNumber: 19, branch: "factory/19-x", state: "closed", isDraft: false });
  // Code: Team Review: teammate reviewed.
  store.upsertIssue({ number: 2, title: "router: team" });
  livePr(store, 102, 2);
  store.appendEvent({ entityKind: "pr", entityId: entityId("pr", 102), kind: "human_review", actor: "shlomi", payload: { verdict: "COMMENTED", reviewer: "shlomi", dedupe: "r:1" } });
  // Code: Team Review: teammate is a requested reviewer.
  store.upsertIssue({ number: 14, title: "router: requested" });
  store.upsertPr({ number: 114, issueNumber: 14, branch: "factory/14-x", state: "open", isDraft: false, reviewRequests: ["teammate"] });
  // Bots never count as team review: bot reviewer plus bot request -> My Review.
  store.upsertIssue({ number: 15, title: "router: bots only" });
  store.upsertPr({ number: 115, issueNumber: 15, branch: "factory/15-x", state: "open", isDraft: false, reviewRequests: ["chatgpt-codex-connector"] });
  store.appendEvent({ entityKind: "pr", entityId: entityId("pr", 115), kind: "human_review", actor: "cursor[bot]", payload: { verdict: "COMMENTED", reviewer: "cursor[bot]", dedupe: "r:b" } });
  // The user's own review is not team review.
  store.upsertIssue({ number: 16, title: "router: user reviewed" });
  livePr(store, 116, 16);
  store.appendEvent({ entityKind: "pr", entityId: entityId("pr", 116), kind: "human_review", actor: USER_LOGIN, payload: { verdict: "COMMENTED", reviewer: USER_LOGIN, dedupe: "r:u" } });
  // Changes Requested: open human CR.
  store.upsertIssue({ number: 3, title: "router: cr" });
  livePr(store, 103, 3);
  store.appendEvent({ entityKind: "pr", entityId: entityId("pr", 103), kind: "human_review", actor: USER_LOGIN, payload: { verdict: "CHANGES_REQUESTED", reviewer: USER_LOGIN, dedupe: "r:2" } });
  // Team Review outranks Changes Requested: teammate engaged plus open CR.
  store.upsertIssue({ number: 17, title: "router: team plus cr" });
  livePr(store, 117, 17);
  store.appendEvent({ entityKind: "pr", entityId: entityId("pr", 117), kind: "human_review", actor: "shlomi", payload: { verdict: "APPROVED", reviewer: "shlomi", dedupe: "r:3" } });
  store.appendEvent({ entityKind: "pr", entityId: entityId("pr", 117), kind: "human_review", actor: USER_LOGIN, payload: { verdict: "CHANGES_REQUESTED", reviewer: USER_LOGIN, dedupe: "r:4" } });
  // Not CR after a steer: same review, then steered.
  store.upsertIssue({ number: 4, title: "router: steered after cr" });
  livePr(store, 104, 4);
  store.appendEvent({ entityKind: "pr", entityId: entityId("pr", 104), kind: "human_review", actor: USER_LOGIN, payload: { verdict: "CHANGES_REQUESTED", reviewer: USER_LOGIN, dedupe: "r:5" } });
  store.appendEvent({ entityKind: "pr", entityId: entityId("pr", 104), kind: "steered", payload: { note: "fixed" }, ts: Date.now() + 1 });
  // Ready to Merge: non-draft, ci green, no open review.
  store.upsertIssue({ number: 5, title: "ingest: ready" });
  livePr(store, 105, 5);
  store.appendEvent({ entityKind: "pr", entityId: entityId("pr", 105), kind: "ci_green", payload: { checks: ["build"] } });
  // Code: My Review: non-draft, ci red.
  store.upsertIssue({ number: 6, title: "ingest: red ci" });
  livePr(store, 106, 6);
  store.appendEvent({ entityKind: "pr", entityId: entityId("pr", 106), kind: "ci_red", payload: { checks: ["build"] } });
  // In Progress: draft.
  store.upsertIssue({ number: 7, title: "ingest: wip" });
  store.upsertPr({ number: 107, issueNumber: 7, branch: "factory/7-x", state: "open", isDraft: true });
  // Backlog + escalated label: no live PR, escalated.
  store.upsertIssue({ number: 11, title: "sidecar: escalated" });
  store.appendEvent({ entityKind: "issue", entityId: entityId("issue", 11), kind: "escalated", payload: { reason: "human needed" } });
  // Todo: no plan, no PR. An obsolete plan row changes nothing.
  store.upsertIssue({ number: 18, title: "sidecar: plain" });
  store.applyPlanAction({ issueNumber: 18, path: "plans/18.md", action: "draft", actor: "orchestrator" });

  const fake = fakeLinear();
  fake.install();
  try {
    await synced(store, fake);
    const stateOf = (title: string) => {
      const call = fake.of("issueCreate").find((c) => ((c.variables.input as { title: string }).title).includes(title));
      assert.ok(call, `issue created for ${title}`);
      return (call!.variables.input as { stateId: string }).stateId;
    };
    assert.equal(stateOf("[PR #101]"), "st-done");
    assert.equal(stateOf("[#1]"), "st-done");
    assert.equal(stateOf("[#12]"), "st-done", "github-closed issue is Done");
    assert.notEqual(stateOf("[#13]"), "st-done", "reconstructed done event is not Done");
    assert.equal(stateOf("[PR #113]"), "st-code-my-review");
    assert.equal(stateOf("[PR #119]"), "st-canceled", "closed unmerged PR is Canceled");
    assert.equal(stateOf("[#19]"), "st-todo", "canceled PR leaves the issue as open work");
    assert.equal(stateOf("[PR #102]"), "st-code-team-review");
    assert.equal(stateOf("[#2]"), "st-code-team-review");
    assert.equal(stateOf("[PR #114]"), "st-code-team-review", "requested teammate reviewer");
    assert.equal(stateOf("[PR #115]"), "st-code-my-review", "bots never count as team review");
    assert.equal(stateOf("[PR #116]"), "st-code-my-review", "the user's own review is not team review");
    assert.equal(stateOf("[PR #103]"), "st-changes-requested");
    assert.equal(stateOf("[#3]"), "st-changes-requested");
    assert.equal(stateOf("[PR #117]"), "st-code-team-review", "team review outranks changes requested");
    assert.equal(stateOf("[PR #104]"), "st-code-my-review", "steered after CR, ci not green");
    assert.equal(stateOf("[PR #105]"), "st-ready-to-merge");
    assert.equal(stateOf("[#5]"), "st-ready-to-merge");
    assert.equal(stateOf("[PR #106]"), "st-code-my-review", "non-draft with red ci");
    assert.equal(stateOf("[PR #107]"), "st-progress", "draft");
    assert.equal(stateOf("[#11]"), "st-backlog");
    assert.equal(stateOf("[#18]"), "st-todo", "obsolete plan row does not gate the issue");
    // The sync never assigns Plan Approved or the old generic state.
    const usedStates = new Set(fake.of("issueCreate").map((c) => (c.variables.input as { stateId: string }).stateId));
    assert.ok(!usedStates.has("st-in-review"), "In Review never assigned");
    assert.ok(!usedStates.has("st-plan-approved"), "Plan Approved is user-only");
    // Escalated issue carries the label.
    const escalatedCreate = fake.of("issueCreate").find((c) => ((c.variables.input as { title: string }).title).includes("[#11]"))!;
    assert.deepEqual((escalatedCreate.variables.input as { labelIds: string[] }).labelIds, ["lbl-sidecar", "lbl-escalated"]);
  } finally {
    fake.restore();
  }
  store.close();
});

test("linear: store.planUserApproved accepts only user actors", () => {
  const store = memStore();
  store.appendEvent({ entityKind: "plan", entityId: entityId("plan", 1), kind: "plan_approved", actor: "orchestrator", payload: {} });
  store.appendEvent({ entityKind: "plan", entityId: entityId("plan", 1), kind: "plan_approved", actor: "factory", payload: {} });
  assert.equal(store.planUserApproved(1), false, "factory actors never count");
  store.applyPlanAction({ issueNumber: 2, path: "plans/2.md", action: "draft", actor: "orchestrator" });
  store.applyPlanAction({ issueNumber: 2, action: "approve", actor: "orchestrator" });
  assert.equal(store.planUserApproved(2), false, "factory_plan approval never counts");
  store.appendEvent({ entityKind: "plan", entityId: entityId("plan", 3), kind: "plan_approved", actor: "user", payload: {} });
  assert.equal(store.planUserApproved(3), true);
  store.appendEvent({ entityKind: "plan", entityId: entityId("plan", 4), kind: "plan_approved", actor: "Shubhaankar-Sharma", payload: {} });
  assert.equal(store.planUserApproved(4), true);
  assert.equal(store.planUserApproved(5), false, "no event, no approval");
  store.close();
});

test("linear: read-back lands one user approval, then idempotent", async () => {
  const store = memStore();
  store.upsertIssue({ number: 42, title: "schema: approve me" });
  store.applyPlanAction({ issueNumber: 42, path: "plans/42.md", action: "draft", actor: "orchestrator" });
  // Factory-approved only: read-back must still land the user event.
  store.applyPlanAction({ issueNumber: 42, action: "approve", actor: "orchestrator" });
  store.db.prepare("INSERT INTO linear_links(entity_id, linear_id, linear_identifier) VALUES ('issue:42', 'lin-42', 'SHU-42')").run();
  store.db.prepare("INSERT INTO linear_links(entity_id, linear_id, linear_identifier) VALUES ('issue:43', 'lin-43', 'SHU-43')").run();
  const fake = fakeLinear();
  fake.issues.push({ identifier: "SHU-42", state: { name: "Plan Approved" } }, { identifier: "SHU-43", state: { name: "In Progress" } });
  fake.install();
  try {
    const first = await syncFromLinear(store);
    assert.deepEqual(first, { approved: ["SHU-42"] });
    // One GraphQL query per call.
    assert.equal(fake.calls.length, 1);
    const events = store.eventsFor("plan", entityId("plan", 42)).filter((e) => e.kind === "plan_approved" && e.actor === USER_LOGIN);
    assert.equal(events.length, 1);
    assert.deepEqual(JSON.parse(events[0].payload!), { source: "linear", linearIdentifier: "SHU-42" });
    assert.equal(store.planUserApproved(42), true);
    assert.equal(store.getPlan(42)!.status, "approved", "plans row follows the read-back");
    // SHU-43 is not in Plan Approved: no event.
    assert.equal(store.eventsFor("plan", entityId("plan", 43)).length, 0);

    const second = await syncFromLinear(store);
    assert.deepEqual(second, { approved: [] });
    assert.equal(
      store.eventsFor("plan", entityId("plan", 42)).filter((e) => e.kind === "plan_approved" && e.actor === USER_LOGIN).length,
      1,
      "no duplicate approval",
    );
  } finally {
    fake.restore();
  }
  store.close();
});

test("linear: drift sends one targeted update, then idempotency returns", async () => {
  const store = memStore();
  store.upsertIssue({ number: 4077, title: "schema: double charge" });
  const fake = fakeLinear();
  fake.install();
  try {
    await synced(store, fake);
    const baseline = fake.mutations().length;

    store.upsertIssue({ number: 4077, title: "schema: double charge", severity: "launch-blocker" });
    const second = await synced(store, fake);
    // Label addition + description change.
    assert.ok(second.mutations > 0);
    assert.ok(fake.mutations().length > baseline);
    assert.ok(fake.of("issueAddLabel").length >= 1);

    const third = await synced(store, fake);
    assert.equal(third.mutations, 0);
  } finally {
    fake.restore();
  }
  store.close();
});

test("linear: priority mapping per triage class with launch-blocker bump", () => {
  assert.equal(priorityFor("SEC", false), 1);
  assert.equal(priorityFor("SEC-adjacent/WR", false), 1);
  assert.equal(priorityFor("DL", false), 1);
  assert.equal(priorityFor("AV", false), 2);
  assert.equal(priorityFor("AV/feature gap", false), 2);
  assert.equal(priorityFor("AV+WR", false), 2);
  assert.equal(priorityFor("WR silent", false), 2);
  assert.equal(priorityFor("WR auth", false), 2);
  assert.equal(priorityFor("WR safety", false), 2);
  assert.equal(priorityFor("WR", false), 3);
  assert.equal(priorityFor("WR (empty results)", false), 3);
  assert.equal(priorityFor("LEAK", false), 3);
  assert.equal(priorityFor("DX", false), 4);
  assert.equal(priorityFor("DX/design", false), 4);
  assert.equal(priorityFor("LATENT", false), 4);
  assert.equal(priorityFor(null, false), 3, "unknown class defaults to medium");
  // Launch-blocker raises one step, never below 1.
  assert.equal(priorityFor("DX", true), 3);
  assert.equal(priorityFor("AV", true), 1);
  assert.equal(priorityFor("SEC", true), 1);
});

test("linear: priority lands on issue and sub-issue, then idempotent", async () => {
  const store = memStore();
  const dir = mkdtempSync(join(tmpdir(), "factory-triage-"));
  const triagePath = join(dir, "triage.md");
  writeFileSync(triagePath, "| Issue | Subsystem | Severity |\n|---|---|---|\n| 70 | router | AV |\n");
  process.env.FACTORY_TRIAGE_PATH = triagePath;
  // launch-blocker bumps AV (2) to urgent (1).
  store.upsertIssue({ number: 70, title: "router: prio", severity: "launch-blocker" });
  store.upsertPr({ number: 170, issueNumber: 70, branch: "factory/70-x", state: "open", isDraft: true });
  // Untriaged issue defaults to medium.
  store.upsertIssue({ number: 71, title: "untriaged" });
  const fake = fakeLinear();
  fake.install();
  try {
    await synced(store, fake);
    const prioOf = (title: string) => {
      const call = fake.of("issueCreate").find((c) => ((c.variables.input as { title: string }).title).includes(title));
      assert.ok(call, `created ${title}`);
      return (call!.variables.input as { priority: number }).priority;
    };
    assert.equal(prioOf("[#70]"), 1);
    assert.equal(prioOf("[PR #170]"), 1, "sub-issue inherits the parent priority");
    assert.equal(prioOf("[#71]"), 3);
    const second = await synced(store, fake);
    assert.equal(second.mutations, 0, "priority rides the content hash");
  } finally {
    delete process.env.FACTORY_TRIAGE_PATH;
    fake.restore();
  }
  store.close();
});

test("linear: no LINEAR_API_KEY is a quiet no-op", async () => {
  const store = memStore();
  store.upsertIssue({ number: 1, title: "untouched" });
  const origFetch = globalThis.fetch;
  const saved = process.env.LINEAR_API_KEY;
  delete process.env.LINEAR_API_KEY;
  let fetchCalled = false;
  globalThis.fetch = (async () => {
    fetchCalled = true;
    throw new Error("must not be called");
  }) as typeof fetch;
  try {
    const result = await syncLinear(store, CFG);
    assert.equal(result, null);
    const back = await syncFromLinear(store);
    assert.equal(back, null);
    assert.equal(fetchCalled, false);
  } finally {
    globalThis.fetch = origFetch;
    if (saved !== undefined) process.env.LINEAR_API_KEY = saved;
  }
  store.close();
});
