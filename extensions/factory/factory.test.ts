/**
 * Tests for the factory store, views, watcher dedup, and command builders.
 * Run: node --test factory.test.ts
 */

import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, entityId } from "./store.ts";
import { Watcher, buildNotifier, isBotLogin, type GhRunner } from "./watcher.ts";
import { syncFromGitHub } from "./sync.ts";
import { buildDashboard, buildNext, buildWhy, renderTable } from "./commands.ts";
import type { FactoryConfig } from "./config.ts";

function memStore(): Store {
  return new Store(":memory:");
}

const CFG: FactoryConfig = { trackerIssues: [], repo: "acme/widgets", pollSeconds: 60 };

interface FakeGh {
  gh: GhRunner;
  state: {
    checks: string;
    prView: string;
    prList: string;
    log: string | null;
  };
  calls: string[];
}

function fakeGh(): FakeGh {
  const state = {
    checks: "[]",
    prView: '{"reviews":[],"comments":[]}',
    prList: "[]",
    log: null as string | null,
  };
  const calls: string[] = [];
  const gh: GhRunner = async (args) => {
    const cmd = args.join(" ");
    calls.push(cmd);
    if (cmd.startsWith("repo view")) return '{"nameWithOwner":"acme/widgets"}';
    if (cmd.startsWith("pr list")) return state.prList;
    if (cmd.startsWith("pr checks")) return state.checks;
    if (cmd.startsWith("pr view")) return state.prView;
    if (cmd.startsWith("run view")) return state.log;
    return null;
  };
  return { gh, state, calls };
}

function seed(store: Store): void {
  store.upsertStream({ name: "payments", worktree: "/tmp/wt/payments" });
  const stream = store.getStream("payments")!;
  store.upsertIssue({ number: 4077, streamId: stream.id, title: "double charge", severity: "high" });
  store.upsertPr({ number: 123, issueNumber: 4077, streamId: stream.id, branch: "factory/4077", headOid: "abc123", draft: true });
}

test("store round-trip: identity rows and events", () => {
  const store = memStore();
  seed(store);

  assert.equal(store.getStream("payments")?.worktree, "/tmp/wt/payments");
  assert.equal(store.getIssue(4077)?.title, "double charge");
  assert.equal(store.getPr(123)?.branch, "factory/4077");

  const id = store.appendEvent({
    entityKind: "issue",
    entityId: entityId("issue", 4077),
    kind: "reported",
    actor: "worker",
    runId: "run-1",
    payload: { summary: "found the bug" },
  });
  assert.ok(id > 0);

  const events = store.eventsFor("issue", entityId("issue", 4077));
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, "reported");
  assert.equal(events[0].run_id, "run-1");
  assert.deepEqual(JSON.parse(events[0].payload!), { summary: "found the bug" });

  // Upsert keeps existing fields when omitted.
  store.upsertIssue({ number: 4077, severity: "critical" });
  assert.equal(store.getIssue(4077)?.title, "double charge");
  assert.equal(store.getIssue(4077)?.severity, "critical");

  store.close();
});

test("stage skills seeded", () => {
  const store = memStore();
  const skills = new Map(store.stageSkills().map((r) => [r.stage, r.skill]));
  assert.equal(skills.get("plan"), "shape");
  assert.equal(skills.get("verify"), "prove-findings");
  assert.equal(skills.get("escalate"), "epic");
  store.close();
});

test("plan lifecycle: draft to on_line, review before draft throws", () => {
  const store = memStore();
  assert.throws(() => store.applyPlanAction({ issueNumber: 9, action: "approve" }));

  store.applyPlanAction({ issueNumber: 9, path: "plans/9.md", action: "draft" });
  assert.equal(store.getPlan(9)?.status, "draft");

  store.applyPlanAction({ issueNumber: 9, action: "review" });
  assert.equal(store.getPlan(9)?.status, "in_review");

  store.applyPlanAction({ issueNumber: 9, action: "approve" });
  store.applyPlanAction({ issueNumber: 9, action: "set_on_line" });
  assert.equal(store.getPlan(9)?.status, "on_line");

  const kinds = store.eventsFor("plan", entityId("plan", 9)).map((e) => e.kind);
  assert.deepEqual(kinds, ["plan_drafted", "plan_reviewed", "plan_approved", "plan_set_on_line"]);
  store.close();
});

test("v_open_problems: ci_red opens, ci_green clears", () => {
  const store = memStore();
  const pr = entityId("pr", 123);
  store.appendEvent({ entityKind: "pr", entityId: pr, kind: "ci_red", payload: { checks: ["build"] }, ts: 1000 });
  let problems = store.openProblems();
  assert.equal(problems.length, 1);
  assert.equal(problems[0].kind, "ci_red");

  store.appendEvent({ entityKind: "pr", entityId: pr, kind: "ci_green", ts: 2000 });
  assert.equal(store.openProblems().length, 0);

  // A green before a red does not clear it.
  store.appendEvent({ entityKind: "pr", entityId: pr, kind: "ci_red", ts: 3000 });
  problems = store.openProblems();
  assert.equal(problems.length, 1);
  store.close();
});

test("v_open_problems: bot_review cleared by addressed note, escalation by resolved note", () => {
  const store = memStore();
  const pr = entityId("pr", 55);
  store.appendEvent({ entityKind: "pr", entityId: pr, kind: "bot_review", ts: 1000, payload: { verdict: "CHANGES_REQUESTED" } });
  store.appendEvent({ entityKind: "issue", entityId: entityId("issue", 7), kind: "escalated", ts: 1000, payload: { reason: "stuck" } });
  assert.equal(store.openProblems().length, 2);

  store.appendEvent({ entityKind: "pr", entityId: pr, kind: "note", ts: 2000, payload: { action: "addressed", text: "fixed" } });
  assert.equal(store.openProblems().length, 1);

  store.appendEvent({ entityKind: "issue", entityId: entityId("issue", 7), kind: "note", ts: 2000, payload: { action: "resolved", text: "shipped" } });
  assert.equal(store.openProblems().length, 0);

  // A plain note without action does not clear.
  store.appendEvent({ entityKind: "pr", entityId: pr, kind: "bot_review", ts: 3000, payload: { verdict: "COMMENTED" } });
  store.appendEvent({ entityKind: "pr", entityId: pr, kind: "note", ts: 4000, payload: { text: "looking" } });
  assert.equal(store.openProblems().length, 1);
  store.close();
});

test("v_loop_counts counts steered events per pr", () => {
  const store = memStore();
  const pr = entityId("pr", 123);
  store.appendEvent({ entityKind: "pr", entityId: pr, kind: "steered" });
  store.appendEvent({ entityKind: "pr", entityId: pr, kind: "steered" });
  store.appendEvent({ entityKind: "pr", entityId: entityId("pr", 9), kind: "steered" });
  const loops = new Map(store.loopCounts().map((r) => [r.entity_id, r.loops]));
  assert.equal(loops.get(pr), 2);
  assert.equal(loops.get(entityId("pr", 9)), 1);
  store.close();
});

test("isBotLogin", () => {
  assert.ok(isBotLogin("cursor[bot]"));
  assert.ok(isBotLogin("Codex-Reviewer"));
  assert.ok(isBotLogin("bugbot"));
  assert.ok(!isBotLogin("shubhaankar"));
});

test("watcher: new ci_red notifies once, recovery emits ci_green, new failure notifies again", async () => {
  const store = memStore();
  seed(store);
  const { gh, state } = fakeGh();
  const watcher = new Watcher(store, gh, CFG);
  const messages: string[] = [];

  state.checks = JSON.stringify([{ name: "build", state: "FAILURE", link: "https://github.com/acme/widgets/actions/runs/42/job/1" }]);
  state.log = "Error: boom\n".repeat(200);

  let events = await watcher.poll((m) => messages.push(m));
  assert.deepEqual(events.map((e) => e.kind), ["ci_red"]);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /ci_red/);
  assert.match(messages[0], /build/);
  // Log excerpt is capped at ~1000 chars.
  const payload = JSON.parse(store.latestEvent("pr", entityId("pr", 123), "ci_red")!.payload!);
  assert.ok(payload.logExcerpt.length <= 1001);

  // Same failure next poll: no new event, no message.
  events = await watcher.poll((m) => messages.push(m));
  assert.equal(events.length, 0);
  assert.equal(messages.length, 1);
  assert.equal(store.eventsFor("pr", entityId("pr", 123)).filter((e) => e.kind === "ci_red").length, 1);

  // Recovery.
  state.checks = JSON.stringify([{ name: "build", state: "SUCCESS" }]);
  events = await watcher.poll((m) => messages.push(m));
  assert.deepEqual(events.map((e) => e.kind), ["ci_green"]);
  assert.equal(messages.length, 1);
  assert.equal(store.openProblems().length, 0);

  // New failure after recovery notifies again.
  state.checks = JSON.stringify([{ name: "build", state: "FAILURE" }]);
  events = await watcher.poll((m) => messages.push(m));
  assert.deepEqual(events.map((e) => e.kind), ["ci_red"]);
  assert.equal(messages.length, 2);
  assert.equal(store.openProblems().length, 1);
  store.close();
});

test("watcher: bot review notified once per submitted review", async () => {
  const store = memStore();
  seed(store);
  const { gh, state } = fakeGh();
  const watcher = new Watcher(store, gh, CFG);
  const messages: string[] = [];
  state.checks = JSON.stringify([{ name: "build", state: "SUCCESS" }]);
  state.prView = JSON.stringify({
    reviews: [
      { author: { login: "cursor[bot]" }, state: "CHANGES_REQUESTED", body: "null deref at foo.ts:12", submittedAt: "2026-01-01T00:00:00Z" },
      { author: { login: "shubhaankar" }, state: "COMMENTED", body: "human note", submittedAt: "2026-01-01T00:01:00Z" },
    ],
    comments: [],
  });

  let events = await watcher.poll((m) => messages.push(m));
  assert.deepEqual(events.map((e) => e.kind), ["bot_review", "human_review"]);
  assert.match(messages[0], /cursor\[bot\]/);
  assert.match(messages[0], /CHANGES_REQUESTED/);
  assert.match(messages[1], /FACTORY human_review: shubhaankar on PR #123 verdict COMMENTED/);

  events = await watcher.poll((m) => messages.push(m));
  assert.equal(events.length, 0);
  assert.equal(messages.length, 2);
  store.close();
});

test("watcher: discovery registers factory/* PRs from gh pr list", async () => {
  const store = memStore();
  const { gh, state } = fakeGh();
  const watcher = new Watcher(store, gh, CFG);
  state.prList = JSON.stringify([
    { number: 200, headRefName: "factory/4077", headRefOid: "def456", isDraft: true },
    { number: 201, headRefName: "feature/other", headRefOid: "zzz", isDraft: false },
  ]);

  await watcher.poll();
  assert.ok(store.getPr(200));
  assert.equal(store.getPr(201), undefined);
  const registered = store.eventsFor("pr", entityId("pr", 200)).filter((e) => e.kind === "registered");
  assert.equal(registered.length, 1);

  // Second poll does not re-register.
  await watcher.poll();
  assert.equal(store.eventsFor("pr", entityId("pr", 200)).filter((e) => e.kind === "registered").length, 1);
  store.close();
});

test("renderTable sizes columns", () => {
  const out = renderTable(["a", "bb"], [["1", "22"], ["333", "4"]]);
  const lines = out.split("\n");
  assert.equal(lines.length, 4);
  assert.match(lines[0], /^a\s+bb$/);
});

test("buildDashboard and buildWhy render from store data", () => {
  const store = memStore();
  seed(store);
  store.applyPlanAction({ issueNumber: 4077, path: "plans/4077.md", action: "draft" });
  store.appendEvent({ entityKind: "issue", entityId: entityId("issue", 4077), kind: "dispatched", runId: "r1", payload: { role: "implement", model: "opus" } });
  store.appendEvent({ entityKind: "pr", entityId: entityId("pr", 123), kind: "review_verdict", payload: { verdict: "APPROVE", summary: "clean" } });
  store.appendEvent({ entityKind: "pr", entityId: entityId("pr", 123), kind: "ci_red", payload: { checks: ["build"] } });

  const dash = buildDashboard(store);
  assert.match(dash, /payments/);
  assert.match(dash, /4077/);
  assert.match(dash, /APPROVE/);
  assert.match(dash, /ci_red pr:123: build/);

  const why = buildWhy(store, "issue", 4077);
  assert.match(why, /plan_drafted/);
  assert.match(why, /dispatched/);
  assert.match(why, /review_verdict/);

  const whyPr = buildWhy(store, "pr", 123);
  assert.match(whyPr, /ci_red/);
  store.close();
});

test("demo: seed, ci_red appears in v_open_problems, ci_green clears it", async () => {
  const store = memStore();
  seed(store);
  const { gh, state } = fakeGh();
  const watcher = new Watcher(store, gh, CFG);

  console.log("--- demo: seeded stream=payments issue=4077 pr=123 ---");
  console.log(buildDashboard(store));

  state.checks = JSON.stringify([{ name: "build", state: "FAILURE" }]);
  const messages: string[] = [];
  await watcher.poll((m) => messages.push(m));
  console.log("--- demo: after ci_red poll ---");
  console.log("problems:", JSON.stringify(store.openProblems(), null, 2));
  console.log("notification:", messages[0].split("\n")[0]);
  assert.equal(store.openProblems().length, 1);

  state.checks = JSON.stringify([{ name: "build", state: "SUCCESS" }]);
  await watcher.poll();
  console.log("--- demo: after ci_green poll ---");
  console.log("problems:", JSON.stringify(store.openProblems()));
  assert.equal(store.openProblems().length, 0);
  store.close();
});

test("migration: an old prs table gains title and body, rows intact", () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-migrate-"));
  const path = join(dir, "factory.db");
  try {
    const old = new DatabaseSync(path);
    old.exec(`CREATE TABLE prs(
      number INTEGER PRIMARY KEY,
      issue_number INTEGER,
      stream_id INTEGER,
      branch TEXT,
      head_oid TEXT,
      draft INTEGER
    )`);
    old.prepare("INSERT INTO prs(number, branch, head_oid, draft) VALUES (?, ?, ?, ?)").run(123, "factory/4077", "abc", 1);
    old.close();

    const store = new Store(path);
    const cols = (store.db.prepare("PRAGMA table_info(prs)").all() as Array<{ name: string }>).map((c) => c.name);
    assert.ok(cols.includes("title"));
    assert.ok(cols.includes("body"));
    assert.ok(cols.includes("base_ref"));
    assert.ok(cols.includes("is_draft"));
    assert.ok(cols.includes("review_decision"));
    const pr = store.getPr(123)!;
    assert.equal(pr.branch, "factory/4077");
    assert.equal(pr.title, null);
    assert.equal(pr.body, null);
    assert.equal(pr.base_ref, null);
    assert.equal(pr.is_draft, null);
    assert.equal(pr.review_decision, null);
    store.upsertPr({ number: 123, title: "fix it", body: "the body", baseRef: "main", isDraft: true, reviewDecision: "changes_required" });
    assert.equal(store.getPr(123)!.title, "fix it");
    assert.equal(store.getPr(123)!.base_ref, "main");
    assert.equal(store.getPr(123)!.is_draft, 1);
    assert.equal(store.getPr(123)!.review_decision, "changes_required");
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sync: stores title and body, body truncated at 4000 chars", async () => {
  const store = memStore();
  const longBody = `Refs #4077 ${"x".repeat(5000)}`;
  const gh: GhRunner = async (args) => {
    const cmd = args.join(" ");
    if (cmd.includes("--state merged")) return "[]";
    if (cmd.startsWith("pr list")) {
      assert.match(cmd, /\btitle\b/, "pr list asks gh for the title field");
      assert.match(cmd, /\bbaseRefName\b/, "pr list asks gh for the base ref field");
      assert.match(cmd, /\bstate\b/, "pr list asks gh for the state field");
      assert.match(cmd, /\breviewDecision\b/, "pr list asks gh for the review decision field");
      return JSON.stringify([
        { number: 4242, title: "fix double charge", headRefName: "factory/s1-4077-fix", headRefOid: "abc", isDraft: true, body: longBody, baseRefName: "factory/s1-4076-parent", state: "OPEN", reviewDecision: "CHANGES_REQUESTED" },
      ]);
    }
    return null;
  };
  const result = await syncFromGitHub(store, CFG, gh);
  assert.equal(result.prs, 1);
  const pr = store.getPr(4242)!;
  assert.equal(pr.title, "fix double charge");
  assert.equal(pr.body!.length, 4000);
  assert.ok(pr.body!.startsWith("Refs #4077"));
  assert.equal(pr.base_ref, "factory/s1-4076-parent");
  assert.equal(pr.state, "open");
  assert.equal(pr.is_draft, 1);
  assert.equal(pr.review_decision, "changes_requested");
  store.close();
});

test("watcher: poll refreshes a missing title and body once, then never again", async () => {
  const store = memStore();
  store.upsertPr({ number: 123, branch: "factory/4077", headOid: "abc" });
  const calls: string[] = [];
  const gh: GhRunner = async (args) => {
    const cmd = args.join(" ");
    calls.push(cmd);
    if (cmd === "pr view 123 --json title,body") return JSON.stringify({ title: "fix double charge", body: "the body" });
    if (cmd.startsWith("pr list")) return "[]";
    if (cmd.startsWith("pr checks")) return "[]";
    if (cmd.startsWith("pr view")) return '{"reviews":[],"comments":[]}';
    return null;
  };
  const watcher = new Watcher(store, gh, CFG);

  await watcher.poll();
  assert.equal(store.getPr(123)!.title, "fix double charge");
  assert.equal(store.getPr(123)!.body, "the body");

  calls.length = 0;
  await watcher.poll();
  assert.ok(!calls.some((c) => c === "pr view 123 --json title,body"), "no refresh once stored");
  store.close();
});

test("watcher: refresh failure is swallowed and retried next poll", async () => {
  const store = memStore();
  store.upsertPr({ number: 123, branch: "factory/4077", headOid: "abc" });
  const gh: GhRunner = async () => null;
  const watcher = new Watcher(store, gh, CFG);
  await watcher.poll();
  assert.equal(store.getPr(123)!.title, null);
  store.close();
});

test("appendEvent: ts override, same-ts events come out in insertion order", () => {
  const store = memStore();
  const ts = 1_700_000_000_000;
  const first = store.appendEvent({ entityKind: "pr", entityId: entityId("pr", 123), kind: "ci_red", ts, payload: { n: 1 } });
  const second = store.appendEvent({ entityKind: "pr", entityId: entityId("pr", 123), kind: "ci_green", ts, payload: { n: 2 } });
  assert.ok(second > first);
  const events = store.eventsFor("pr", entityId("pr", 123));
  assert.deepEqual(events.map((e) => e.kind), ["ci_red", "ci_green"]);
  assert.deepEqual(events.map((e) => e.ts), [ts, ts]);
  store.close();
});

test("sync: merged factory PRs land state and merged_at", async () => {
  const store = memStore();
  const gh: GhRunner = async (args) => {
    const cmd = args.join(" ");
    if (cmd.includes("--state merged")) {
      assert.match(cmd, /head:factory\//);
      return JSON.stringify([
        { number: 4419, title: "fix double charge", baseRefName: "main", headRefName: "factory/s1-4077-fix", mergedAt: "2026-08-10T00:00:00Z" },
        { number: 9999, title: "other", baseRefName: "main", headRefName: "feature/x", mergedAt: "2026-08-09T00:00:00Z" },
      ]);
    }
    if (cmd.startsWith("pr list")) return "[]";
    return null;
  };
  await syncFromGitHub(store, CFG, gh);
  const pr = store.getPr(4419)!;
  assert.equal(pr.state, "merged");
  assert.equal(pr.merged_at, "2026-08-10T00:00:00Z");
  assert.equal(pr.base_ref, "main");
  assert.equal(store.getPr(9999), undefined);
  store.close();
});

test("watcher: merged PR lands state_changed and closes the linked issue exactly once", async () => {
  const store = memStore();
  store.upsertIssue({ number: 4077, title: "double charge" });
  store.upsertPr({ number: 4419, issueNumber: 4077, branch: "factory/s1-4077-fix", title: "t", body: "b", state: "merged", mergedAt: "2026-08-10T00:00:00Z" });
  const calls: string[] = [];
  const gh: GhRunner = async (args) => {
    const cmd = args.join(" ");
    calls.push(cmd);
    if (cmd.startsWith("issue close")) return "";
    if (cmd.startsWith("pr list")) return "[]";
    if (cmd.startsWith("pr checks")) return "[]";
    if (cmd.startsWith("pr view")) return '{"reviews":[],"comments":[]}';
    return null;
  };
  const watcher = new Watcher(store, gh, CFG);
  const messages: string[] = [];
  await watcher.poll((m) => messages.push(m));

  const prEvents = store.eventsFor("pr", entityId("pr", 4419)).filter((e) => e.kind === "state_changed");
  assert.equal(prEvents.length, 1);
  assert.deepEqual(JSON.parse(prEvents[0].payload!), { status: "merged", mergedAt: "2026-08-10T00:00:00Z" });
  const issueEvents = store.eventsFor("issue", entityId("issue", 4077)).filter((e) => e.kind === "state_changed");
  assert.equal(issueEvents.length, 1);
  assert.equal(JSON.parse(issueEvents[0].payload!).status, "closed");
  assert.deepEqual(calls.filter((c) => c.startsWith("issue close")), ["issue close 4077 --comment Fixed by #4419."]);
  assert.deepEqual(messages, ["PR #4419 merged; closed #4077"]);

  // Second poll: no duplicate close, no duplicate notification.
  await watcher.poll((m) => messages.push(m));
  assert.equal(calls.filter((c) => c.startsWith("issue close")).length, 1);
  assert.equal(messages.length, 1);
  store.close();
});

test("watcher: a failing issue close is swallowed and retried next poll", async () => {
  const store = memStore();
  store.upsertIssue({ number: 4077, title: "double charge" });
  store.upsertPr({ number: 4419, issueNumber: 4077, branch: "factory/s1-4077-fix", title: "t", body: "b", state: "merged", mergedAt: "2026-08-10T00:00:00Z" });
  let closeFails = true;
  const calls: string[] = [];
  const gh: GhRunner = async (args) => {
    const cmd = args.join(" ");
    calls.push(cmd);
    if (cmd.startsWith("issue close")) return closeFails ? null : "";
    if (cmd.startsWith("pr list")) return "[]";
    if (cmd.startsWith("pr checks")) return "[]";
    if (cmd.startsWith("pr view")) return '{"reviews":[],"comments":[]}';
    return null;
  };
  const watcher = new Watcher(store, gh, CFG);
  const messages: string[] = [];

  await watcher.poll((m) => messages.push(m));
  assert.equal(store.eventsFor("issue", entityId("issue", 4077)).filter((e) => e.kind === "state_changed").length, 0);
  assert.deepEqual(messages, ["PR #4419 merged"]);

  closeFails = false;
  await watcher.poll((m) => messages.push(m));
  assert.equal(calls.filter((c) => c.startsWith("issue close")).length, 2);
  const issueEvents = store.eventsFor("issue", entityId("issue", 4077)).filter((e) => e.kind === "state_changed");
  assert.equal(issueEvents.length, 1);
  assert.equal(JSON.parse(issueEvents[0].payload!).status, "closed");
  assert.deepEqual(messages[1], "PR #4419 merged; closed #4077");
  store.close();
});

test("watcher: human reviews and comments land as human_review, deduped", async () => {
  const store = memStore();
  store.upsertPr({ number: 4419, branch: "factory/s1-4077-fix", headOid: "abc", title: "t", body: "b" });
  const gh: GhRunner = async (args) => {
    const cmd = args.join(" ");
    if (cmd.startsWith("pr list")) return "[]";
    if (cmd.startsWith("pr checks")) return "[]";
    if (cmd.startsWith("pr view")) {
      return JSON.stringify({
        reviews: [
          { author: { login: "codex[bot]" }, state: "APPROVED", body: "lgtm", submittedAt: "2026-08-10T00:00:00Z" },
          { author: { login: "shlomi-noach" }, state: "CHANGES_REQUESTED", body: "this breaks repl", submittedAt: "2026-08-10T01:00:00Z" },
        ],
        comments: [{ author: { login: "alice" }, body: "please also update the docs", createdAt: "2026-08-10T02:00:00Z" }],
      });
    }
    return null;
  };
  const watcher = new Watcher(store, gh, CFG);
  const messages: string[] = [];

  const events = await watcher.poll((m) => messages.push(m));
  assert.deepEqual(events.map((e) => e.kind), ["bot_review", "human_review", "human_review"]);
  const human = store.eventsFor("pr", entityId("pr", 4419)).filter((e) => e.kind === "human_review");
  assert.equal(human.length, 2);
  const review = JSON.parse(human[0].payload!);
  assert.equal(review.verdict, "CHANGES_REQUESTED");
  assert.equal(review.reviewer, "shlomi-noach");
  assert.equal(review.dedupe, "review:shlomi-noach:2026-08-10T01:00:00Z");
  const comment = JSON.parse(human[1].payload!);
  assert.equal(comment.verdict, "comment");
  assert.equal(comment.reviewer, "alice");
  assert.match(messages[0], /^FACTORY bot_review: codex\[bot\] on PR #4419/);
  assert.match(messages[1], /^FACTORY human_review: shlomi-noach on PR #4419 verdict CHANGES_REQUESTED\./);
  assert.match(messages[2], /^FACTORY human_review: alice on PR #4419 verdict comment\./);

  const again = await watcher.poll((m) => messages.push(m));
  assert.equal(again.length, 0);
  assert.equal(messages.length, 3);
  store.close();
});

test("watcher: a rate-limited gh backs off and recovers on success", async () => {
  const store = memStore();
  mock.timers.enable({ apis: ["Date"] });
  try {
    let calls = 0;
    let limited = true;
    const gh: GhRunner = Object.assign(
      async (args: string[]) => {
        calls++;
        gh.rateLimited = limited;
        if (limited) return null;
        const cmd = args.join(" ");
        if (cmd.startsWith("pr list")) return "[]";
        return null;
      },
      { rateLimited: true },
    );
    const w = new Watcher(store, gh, { trackerIssues: [], repo: "acme/widgets", pollSeconds: 60 });

    await w.poll();
    assert.equal(calls, 1);
    // Backoff armed: 2 x 60s. An immediate poll is skipped.
    await w.poll();
    assert.equal(calls, 1);

    // Past the backoff window the poll runs again. gh is healthy now, so the
    // backoff clears and the next poll is not skipped.
    mock.timers.tick(121_000);
    limited = false;
    await w.poll();
    assert.equal(calls, 2);
    await w.poll();
    assert.equal(calls, 3);
  } finally {
    mock.timers.reset();
  }
  store.close();
});

test("watcher: more than 5 gh calls in one poll logs a consolidation warning", async () => {
  const store = memStore();
  store.upsertPr({ number: 1, branch: "factory/a-1", headOid: "x" });
  store.upsertPr({ number: 2, branch: "factory/a-2", headOid: "y" });
  const gh: GhRunner = async (args) => {
    const cmd = args.join(" ");
    if (cmd.startsWith("pr list")) return "[]";
    if (cmd.startsWith("pr checks")) return "[]";
    if (cmd.startsWith("pr view")) return '{"reviews":[],"comments":[]}';
    return null;
  };
  const watcher = new Watcher(store, gh, CFG);
  const orig = console.warn;
  const warnings: string[] = [];
  console.warn = (m: unknown) => warnings.push(String(m));
  try {
    await watcher.poll();
  } finally {
    console.warn = orig;
  }
  // The fake fails GraphQL, so the REST fallback runs: 1 open pr list +
  // 1 merged pr list + 1 failed GraphQL + 2 PRs x (meta + checks + reviews)
  // = 9 calls. Only the degraded path costs this much.
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /9 gh calls in one poll/);
  assert.match(warnings[0], /GraphQL/);
  store.close();
});

/** Builds a GraphQL response body over repository aliases pr<N>. */
function gqlResponse(nodes: Record<number, unknown | null>, errors?: unknown[]): string {
  const repository: Record<string, unknown> = {};
  for (const [n, node] of Object.entries(nodes)) repository[`pr${n}`] = node;
  return JSON.stringify({ data: { repository }, ...(errors ? { errors } : {}) });
}

function gqlPr(over: Record<string, unknown>): Record<string, unknown> {
  return {
    state: "OPEN",
    isDraft: false,
    reviewDecision: null,
    mergedAt: null,
    merged: false,
    headRefName: "factory/s1-x",
    baseRefName: "main",
    title: "t",
    body: "b",
    reviews: { nodes: [] },
    comments: { nodes: [] },
    commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS", contexts: { nodes: [{ name: "build", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: "" }] } } } }] },
    ...over,
  };
}

test("watcher: one GraphQL call serves ci red, ci green, human review, bot comment, meta refresh", async () => {
  const store = memStore();
  store.upsertPr({ number: 100, branch: "factory/s1-a", title: "t", body: "b" });
  store.upsertPr({ number: 101, branch: "factory/s1-b", title: "t", body: "b" });
  store.upsertPr({ number: 102, branch: "factory/s1-c" });
  store.appendEvent({ entityKind: "pr", entityId: entityId("pr", 101), kind: "ci_red", payload: { checks: ["build"] } });

  const calls: string[] = [];
  const gh: GhRunner = async (args) => {
    const cmd = args.join(" ");
    calls.push(cmd);
    if (cmd.startsWith("api graphql")) {
      return gqlResponse({
        100: gqlPr({
          commits: { nodes: [{ commit: { statusCheckRollup: { state: "FAILURE", contexts: { nodes: [{ name: "build", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://github.com/acme/widgets/actions/runs/55/job/1" }] } } } }] },
        }),
        101: gqlPr({}),
        102: gqlPr({
          title: "fresh title",
          body: "fresh body",
          isDraft: true,
          reviewDecision: "CHANGES_REQUESTED",
          reviews: { nodes: [{ author: { login: "shlomi-noach" }, state: "CHANGES_REQUESTED", body: "guard the retry", submittedAt: "2026-08-11T01:00:00Z" }] },
          comments: { nodes: [{ author: { login: "codex[bot]" }, body: "null deref at foo.ts:12", createdAt: "2026-08-11T02:00:00Z" }] },
        }),
      });
    }
    if (cmd.startsWith("pr list")) return "[]";
    if (cmd.startsWith("run view")) return "Error: boom";
    return null;
  };
  const watcher = new Watcher(store, gh, CFG);
  const messages: Array<{ m: string; level: string }> = [];
  const events = await watcher.poll((m, level) => messages.push({ m, level }));

  assert.deepEqual(events.map((e) => e.kind), ["ci_red", "ci_green", "human_review", "bot_review"]);
  assert.deepEqual(events.map((e) => e.level), ["action", "info", "action", "action"]);
  assert.deepEqual(events.map((e) => e.prNumber), [100, 101, 102, 102]);

  const red = JSON.parse(store.latestEvent("pr", entityId("pr", 100), "ci_red")!.payload!);
  assert.deepEqual(red.checks, ["build"]);
  assert.match(red.logExcerpt, /boom/);
  const human = JSON.parse(store.latestEvent("pr", entityId("pr", 102), "human_review")!.payload!);
  assert.equal(human.dedupe, "review:shlomi-noach:2026-08-11T01:00:00Z");
  const bot = JSON.parse(store.latestEvent("pr", entityId("pr", 102), "bot_review")!.payload!);
  assert.equal(bot.dedupe, "comment:codex[bot]:2026-08-11T02:00:00Z");

  const pr102 = store.getPr(102)!;
  assert.equal(pr102.title, "fresh title");
  assert.equal(pr102.body, "fresh body");
  assert.equal(pr102.is_draft, 1);
  assert.equal(pr102.review_decision, "changes_requested");
  assert.equal(pr102.state, "open");

  // One GraphQL call covers all three PRs; run view is event-driven.
  assert.equal(calls.filter((c) => c.startsWith("api graphql")).length, 1);
  assert.deepEqual(calls.filter((c) => !c.startsWith("api graphql")), ["pr list --author @me --state open --json number,headRefName,headRefOid,isDraft", "run view 55 --log-failed"]);
  assert.match(messages[0].m, /FACTORY ci_red: PR #100/);

  // Second poll: same data, no new events.
  const again = await watcher.poll();
  assert.equal(again.length, 0);
  store.close();
});

test("watcher: a partial GraphQL error processes the good nodes and skips the null ones", async () => {
  const store = memStore();
  store.upsertPr({ number: 100, branch: "factory/s1-a", title: "t", body: "b" });
  store.upsertPr({ number: 101, branch: "factory/s1-b", title: "t", body: "b" });
  const gh: GhRunner = async (args) => {
    const cmd = args.join(" ");
    if (cmd.startsWith("api graphql")) {
      return gqlResponse(
        {
          100: gqlPr({
            reviews: { nodes: [{ author: { login: "shlomi-noach" }, state: "APPROVED", body: "ok", submittedAt: "2026-08-11T01:00:00Z" }] },
          }),
          101: null,
        },
        [{ type: "NOT_FOUND", path: ["repository", "pr101"], message: "gone" }],
      );
    }
    if (cmd.startsWith("pr list")) return "[]";
    return null;
  };
  const watcher = new Watcher(store, gh, CFG);
  const events = await watcher.poll();
  assert.deepEqual(events.map((e) => e.kind), ["human_review"]);
  assert.equal(events[0].prNumber, 100);
  assert.equal(events[0].level, "info");
  assert.equal(store.eventsFor("pr", entityId("pr", 101)).length, 0);
  store.close();
});

test("watcher: a total GraphQL failure falls back to per-PR REST for that poll", async () => {
  const store = memStore();
  store.upsertPr({ number: 100, branch: "factory/s1-a", title: "t", body: "b" });
  const calls: string[] = [];
  const gh: GhRunner = async (args) => {
    const cmd = args.join(" ");
    calls.push(cmd);
    if (cmd.startsWith("api graphql")) return null;
    if (cmd.startsWith("pr list")) return "[]";
    if (cmd.startsWith("pr checks")) return JSON.stringify([{ name: "build", state: "FAILURE" }]);
    if (cmd.startsWith("pr view")) return '{"reviews":[],"comments":[]}';
    return null;
  };
  const watcher = new Watcher(store, gh, CFG);
  const events = await watcher.poll();
  assert.deepEqual(events.map((e) => e.kind), ["ci_red"]);
  assert.equal(calls.filter((c) => c.startsWith("api graphql")).length, 1);
  assert.ok(calls.includes("pr checks 100 --json name,state,link"));
  assert.ok(calls.includes("pr view 100 --json reviews,comments"));
  store.close();
});

test("watcher: a quiet poll costs at most 3 gh calls and stays silent", async () => {
  const store = memStore();
  for (const n of [100, 101, 102]) store.upsertPr({ number: n, branch: `factory/s1-${n}`, title: "t", body: "b" });
  const cfg = { trackerIssues: [4077], repo: "acme/widgets", pollSeconds: 60 };
  let calls = 0;
  const gh: GhRunner = async (args) => {
    calls++;
    const cmd = args.join(" ");
    if (cmd.startsWith("api graphql")) return gqlResponse({ 100: gqlPr({}), 101: gqlPr({}), 102: gqlPr({}) });
    if (cmd.startsWith("pr list")) return "[]";
    if (cmd.startsWith("issue view")) return '{"title":"tracker","body":"","comments":[]}';
    return null;
  };
  const watcher = new Watcher(store, gh, cfg);
  const orig = console.warn;
  const warnings: string[] = [];
  console.warn = (m: unknown) => warnings.push(String(m));
  try {
    await watcher.poll();
  } finally {
    console.warn = orig;
  }
  // 1 pr list + 1 tracker issue view + 1 GraphQL = 3.
  assert.equal(calls, 3);
  assert.equal(warnings.length, 0);
  store.close();
});

test("notifier: info toasts through ui.notify, actionable steers, headless drops info", () => {
  const sent: Array<{ message: string; options: unknown }> = [];
  const toasts: string[] = [];
  const pi = { sendUserMessage: (message: string, options: unknown) => sent.push({ message, options }) };
  const ctx = { hasUI: true, ui: { notify: (m: string, t: string) => toasts.push(`${t}:${m}`) } };
  const notify = buildNotifier(pi as never, ctx as never);

  notify("PR #1 merged; closed #2", "info");
  notify("FACTORY human_review: shlomi-noach on PR #4419 verdict CHANGES_REQUESTED.", "action");
  assert.deepEqual(toasts, ["info:PR #1 merged; closed #2"]);
  assert.deepEqual(sent, [
    { message: "FACTORY human_review: shlomi-noach on PR #4419 verdict CHANGES_REQUESTED.", options: { deliverAs: "steer" } },
  ]);

  const headless = buildNotifier(pi as never, { hasUI: false } as never);
  headless("quiet toast", "info");
  headless("still actionable", "action");
  assert.equal(toasts.length, 1);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].message, "still actionable");
});

test("sweep: sync, merge-close, reaper, orphans; second run changes nothing", async () => {
  const store = memStore();
  const cfg = { trackerIssues: [4077], repo: "acme/widgets", pollSeconds: 60 };
  store.upsertIssue({ number: 4077, title: "double charge" });
  store.upsertIssue({ number: 9999, title: "removed from tracker" });
  store.upsertPr({ number: 4419, issueNumber: 4077, branch: "factory/s1-4077-fix", title: "t", body: "b", state: "open" });
  const old = Date.now() - 3 * 60 * 60 * 1000;
  store.appendEvent({
    entityKind: "issue",
    entityId: entityId("issue", 9999),
    kind: "dispatched",
    runId: "run-ghost",
    ts: old,
    payload: { backend: "local", runId: "run-ghost" },
  });

  const calls: string[] = [];
  const gh: GhRunner = async (args) => {
    const cmd = args.join(" ");
    calls.push(cmd);
    if (cmd.includes("sub_issues")) {
      return cmd.includes(".number") ? "4077" : '{"number":4077,"title":"double charge","state":"open","labels":[]}';
    }
    if (cmd.includes("--state merged")) {
      return JSON.stringify([{ number: 4419, title: "t", baseRefName: "main", headRefName: "factory/s1-4077-fix", mergedAt: "2026-08-11T09:00:00Z" }]);
    }
    if (cmd.startsWith("pr list")) return "[]";
    if (cmd.startsWith("issue close")) return "";
    return null;
  };

  const saved = process.env.CURSOR_API_KEY;
  delete process.env.CURSOR_API_KEY;
  try {
    const { runSweep } = await import("./commands.ts");
    const first = await runSweep(store, cfg, gh);
    console.log("--- sweep 1 ---\n" + first);
    assert.match(first, /sync: 1 issues, 0 open PRs, 0 linked/);
    assert.match(first, /merge-close: 1 merged PRs, 1 issues closed \(#4077\)/);
    assert.match(first, /local runs: 1 reaped/);
    assert.match(first, /cursor runs: skipped/);
    assert.match(first, /orphans \(report only\): #9999/);

    // Events landed: pr merged, issue closed, run stopped.
    assert.equal(JSON.parse(store.latestEvent("pr", entityId("pr", 4419), "state_changed")!.payload!).status, "merged");
    assert.equal(JSON.parse(store.latestEvent("issue", entityId("issue", 4077), "state_changed")!.payload!).status, "closed");
    const runEvents = store.db.prepare("SELECT * FROM events WHERE run_id = 'run-ghost' AND kind = 'state_changed'").all();
    assert.equal(JSON.parse((runEvents[0] as { payload: string }).payload).state, "stopped");

    const closesAfterFirst = calls.filter((c) => c.startsWith("issue close")).length;
    assert.equal(closesAfterFirst, 1);

    const second = await runSweep(store, cfg, gh);
    console.log("--- sweep 2 ---\n" + second);
    assert.match(second, /merge-close: 0 merged PRs, 0 issues closed/);
    assert.match(second, /local runs: 0 reaped/);
    assert.match(second, /orphans \(report only\): #9999/);
    assert.equal(calls.filter((c) => c.startsWith("issue close")).length, 1, "no duplicate close");
  } finally {
    if (saved !== undefined) process.env.CURSOR_API_KEY = saved;
  }
  store.close();
});

test("session gate: PI_FACTORY unset wires nothing, =1 starts the poll timer", async () => {
  const { startFactorySession } = await import("./session.ts");
  const store = memStore();
  const cfg = { trackerIssues: [], repo: null, pollSeconds: 60 };
  const statuses: unknown[] = [];
  const ctx = { hasUI: true, ui: { setStatus: (...a: unknown[]) => statuses.push(a), notify: () => {} } };
  const pi = { sendUserMessage: () => {} };
  mock.timers.enable({ apis: ["setInterval"] });
  const savedFactory = process.env.PI_FACTORY;
  const flush = () => new Promise((r) => setTimeout(r, 10));
  try {
    delete process.env.PI_FACTORY;
    const off = await startFactorySession(pi as never, store, cfg, ctx as never);
    assert.equal(off.polling, false);
    mock.timers.tick(61_000);
    await flush();
    assert.equal(statuses.length, 0, "no timer, no poll outside the factory pi");
    off.stop();

    process.env.PI_FACTORY = "1";
    const on = await startFactorySession(pi as never, store, cfg, ctx as never);
    assert.equal(on.polling, true);
    assert.equal(statuses.length, 0, "no statusline footer, ever");
    on.stop();
  } finally {
    if (savedFactory === undefined) delete process.env.PI_FACTORY;
    else process.env.PI_FACTORY = savedFactory;
    mock.timers.reset();
  }
  store.close();
});

test("no statusline: session.ts never calls setStatus", () => {
  const src = readFileSync(new URL("./session.ts", import.meta.url), "utf8");
  assert.ok(!src.includes("setStatus"), "session.ts must not call setStatus");
  assert.ok(!/function footer/.test(src), "session.ts must not define a footer");
});

test("session guard: PI_FACTORY=1 without CURSOR_API_KEY toasts and steers once", async () => {
  const { startFactorySession } = await import("./session.ts");
  const store = memStore();
  const cfg = { trackerIssues: [], repo: null, pollSeconds: 60 };
  const toasts: Array<[string, string]> = [];
  const sent: Array<{ message: string; options: unknown }> = [];
  const pi = { sendUserMessage: (message: string, options: unknown) => sent.push({ message, options }) };
  const ctx = { hasUI: true, ui: { setStatus: () => {}, notify: (m: string, t: string) => toasts.push([m, t]) } };
  const savedFactory = process.env.PI_FACTORY;
  const savedKey = process.env.CURSOR_API_KEY;
  try {
    process.env.PI_FACTORY = "1";
    delete process.env.CURSOR_API_KEY;
    delete process.env.LINEAR_API_KEY;
    const s1 = await startFactorySession(pi as never, store, cfg, ctx as never);
    const cursorToast = toasts.find(([m]) => m.includes("CURSOR_API_KEY"));
    assert.ok(cursorToast);
    assert.equal(cursorToast[1], "error");
    assert.deepEqual(sent, [{ message: cursorToast[0], options: { deliverAs: "steer" } }]);
    const linearToast = toasts.find(([m]) => m.includes("LINEAR_API_KEY"));
    assert.ok(linearToast);
    assert.equal(linearToast[1], "warning");
    s1.stop();

    toasts.length = 0;
    sent.length = 0;
    process.env.CURSOR_API_KEY = "test-key";
    process.env.LINEAR_API_KEY = "test-key";
    const s2 = await startFactorySession(pi as never, store, cfg, ctx as never);
    assert.equal(toasts.length, 0, "guards stay quiet when both keys are present");
    assert.equal(sent.length, 0);
    s2.stop();
  } finally {
    if (savedFactory === undefined) delete process.env.PI_FACTORY;
    else process.env.PI_FACTORY = savedFactory;
    if (savedKey === undefined) delete process.env.CURSOR_API_KEY;
    else process.env.CURSOR_API_KEY = savedKey;
    delete process.env.LINEAR_API_KEY;
  }
  store.close();
});

test("factory_dispatch: an executor failure surfaces as a tool error, nothing recorded", async () => {
  const { registerTools } = await import("./tools.ts");
  const tools = new Map<string, { execute: (id: string, params: never) => Promise<unknown> }>();
  const pi = { registerTool: (t: { name: string } & (typeof tools extends Map<string, infer V> ? V : never)) => tools.set(t.name, t) };
  const store = memStore();
  registerTools(pi as never, store);

  const dispatch = tools.get("factory_dispatch")!;
  const saved = process.env.CURSOR_API_KEY;
  delete process.env.CURSOR_API_KEY;
  try {
    await assert.rejects(
      dispatch.execute("t1", {
        issue_number: 4106,
        role: "worker",
        branch: "factory/s1-4106-x",
        prompt: "Fix it.",
        backend: "cursor",
      } as never),
      /CURSOR_API_KEY is not set\./,
    );
    assert.equal(store.db.prepare("SELECT count(*) n FROM events WHERE kind = 'dispatched'").get()!.n, 0);
  } finally {
    if (saved !== undefined) process.env.CURSOR_API_KEY = saved;
  }
  store.close();
});

test("/factory next: severity order, blocked reasons, done excluded", () => {
  const store = memStore();
  store.upsertIssue({ number: 10, title: "lb second", severity: "launch-blocker" });
  store.upsertIssue({ number: 5, title: "high with open pr", severity: "high" });
  store.upsertIssue({ number: 3, title: "no severity" });
  store.upsertIssue({ number: 7, title: "lb first", severity: "launch-blocker" });
  store.upsertIssue({ number: 8, title: "escalated one" });
  store.upsertIssue({ number: 9, title: "closed one" });
  store.upsertIssue({ number: 11, title: "merged one" });
  store.upsertPr({ number: 300, issueNumber: 5, branch: "factory/5-x", state: "open" });
  store.upsertPr({ number: 301, issueNumber: 11, branch: "factory/11-x", state: "merged" });
  store.appendEvent({ entityKind: "issue", entityId: entityId("issue", 8), kind: "escalated", payload: { reason: "needs human" } });
  store.appendEvent({ entityKind: "issue", entityId: entityId("issue", 9), kind: "state_changed", payload: { status: "closed" } });

  const out = buildNext(store);
  const lines = out.split("\n");
  const readyIdx = ["#7", "#10", "#3"].map((n) => lines.findIndex((l) => l.includes(n)));
  assert.ok(readyIdx[0] < readyIdx[1] && readyIdx[1] < readyIdx[2], `order: ${out}`);
  assert.ok(lines.every((l) => !l.includes("#9") && !l.includes("#11")), "done issues excluded");
  assert.match(out, /#5 \[high\] high with open pr — blocked: PR #300 open/);
  assert.match(out, /#8 \[no-severity\] escalated one — blocked: escalated/);
  store.close();
});
