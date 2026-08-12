/**
 * Tests for runwatch: pollCursorRuns transitions, dedup, terminal reported
 * events, per-run failure swallowing, and cancelFactoryRun over a fake
 * CursorCloud seam.
 */

import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { Store, entityId, type EventRow } from "./store.ts";
import { pollCursorRuns, cancelFactoryRun, type CursorCloud, type CursorRunSnapshot } from "./runwatch.ts";

// pollCursorRuns takes the REST path when the key is set. Tests that exercise
// the seam path need the key gone; tests that set it restore it themselves.
beforeEach(() => {
  delete process.env.CURSOR_API_KEY;
});

function memStore(): Store {
  return new Store(":memory:");
}

interface FakeCloud {
  cloud: CursorCloud;
  snapshots: Map<string, CursorRunSnapshot>;
  cancelled: string[];
  failOn: Set<string>;
}

function fakeCloud(): FakeCloud {
  const snapshots = new Map<string, CursorRunSnapshot>();
  const cancelled: string[] = [];
  const failOn = new Set<string>();
  const cloud: CursorCloud = {
    async fetch(runId) {
      if (failOn.has(runId)) throw new Error("cloud exploded");
      const snap = snapshots.get(runId);
      if (!snap) throw new Error(`no snapshot for ${runId}`);
      return snap;
    },
    async cancel(runId, agentId) {
      cancelled.push(`${runId}@${agentId}`);
    },
  };
  return { cloud, snapshots, cancelled, failOn };
}

function dispatchCursorRun(store: Store, runId: string, agentId: string, issue = 4106): void {
  store.appendEvent({
    entityKind: "issue",
    entityId: entityId("issue", issue),
    kind: "dispatched",
    runId,
    payload: { backend: "cursor", runId, agentId, role: "worker", model: "composer-2.5" },
  });
}

function events(store: Store, kind: string): EventRow[] {
  return store.db.prepare("SELECT * FROM events WHERE kind = ? ORDER BY ts, id").all(kind) as unknown as EventRow[];
}

test("pollCursorRuns: a status transition lands exactly one state_changed", async () => {
  const store = memStore();
  const fake = fakeCloud();
  dispatchCursorRun(store, "run-1", "bc-1");
  fake.snapshots.set("run-1", { status: "running" });

  await pollCursorRuns(store, fake.cloud);
  const changes = events(store, "state_changed");
  assert.equal(changes.length, 1);
  const payload = JSON.parse(changes[0].payload!);
  assert.equal(payload.runId, "run-1");
  assert.equal(payload.status, "running");
});

test("pollCursorRuns: no-change poll lands nothing", async () => {
  const store = memStore();
  const fake = fakeCloud();
  dispatchCursorRun(store, "run-1", "bc-1");
  fake.snapshots.set("run-1", { status: "running" });

  await pollCursorRuns(store, fake.cloud);
  await pollCursorRuns(store, fake.cloud);
  await pollCursorRuns(store, fake.cloud);
  assert.equal(events(store, "state_changed").length, 1);
});

test("pollCursorRuns: terminal status lands state_changed plus reported with prUrl", async () => {
  const store = memStore();
  const fake = fakeCloud();
  dispatchCursorRun(store, "run-1", "bc-1");
  fake.snapshots.set("run-1", { status: "running" });
  await pollCursorRuns(store, fake.cloud);

  fake.snapshots.set("run-1", {
    status: "finished",
    result: "oracle green, PR opened",
    prUrl: "https://github.com/acme/widgets/pull/4242",
  });
  await pollCursorRuns(store, fake.cloud);

  const changes = events(store, "state_changed");
  assert.equal(changes.length, 2);
  assert.equal(JSON.parse(changes[1].payload!).status, "finished");

  const reports = events(store, "reported");
  assert.equal(reports.length, 1);
  const report = JSON.parse(reports[0].payload!);
  assert.equal(report.prUrl, "https://github.com/acme/widgets/pull/4242");
  assert.match(report.summary, /oracle green/);

  // Terminal runs leave the open set. A later poll fetches nothing.
  fake.snapshots.clear();
  await pollCursorRuns(store, fake.cloud);
  assert.equal(events(store, "state_changed").length, 2);
  assert.equal(events(store, "reported").length, 1);
});

test("pollCursorRuns: a failing fetch is swallowed and the run is retried next poll", async () => {
  const store = memStore();
  const fake = fakeCloud();
  dispatchCursorRun(store, "run-bad", "bc-2");
  dispatchCursorRun(store, "run-good", "bc-3");
  fake.failOn.add("run-bad");
  fake.snapshots.set("run-good", { status: "running" });

  await pollCursorRuns(store, fake.cloud);
  assert.equal(events(store, "state_changed").length, 1);

  fake.failOn.delete("run-bad");
  fake.snapshots.set("run-bad", { status: "running" });
  await pollCursorRuns(store, fake.cloud);
  assert.equal(events(store, "state_changed").length, 2);
});

test("pollCursorRuns: runs without an agent id are skipped, never crash", async () => {
  const store = memStore();
  const fake = fakeCloud();
  store.appendEvent({
    entityKind: "issue",
    entityId: entityId("issue", 4106),
    kind: "dispatched",
    runId: "run-legacy",
    payload: { backend: "cursor", runId: "run-legacy", role: "worker" },
  });
  await pollCursorRuns(store, fake.cloud);
  assert.equal(events(store, "state_changed").length, 0);
});

test("cancelFactoryRun: cursor run cancels through the seam and notes it", async () => {
  const saved = process.env.CURSOR_API_KEY;
  process.env.CURSOR_API_KEY = "test-key";
  try {
    const store = memStore();
    const fake = fakeCloud();
    dispatchCursorRun(store, "run-1", "bc-1");
    const outcome = await cancelFactoryRun(store, "run-1", fake.cloud);
    assert.equal(outcome.ok, true);
    assert.deepEqual(fake.cancelled, ["run-1@bc-1"]);
    const notes = events(store, "note");
    assert.equal(notes.length, 1);
    assert.equal(JSON.parse(notes[0].payload!).action, "cancel");
  } finally {
    if (saved === undefined) delete process.env.CURSOR_API_KEY;
    else process.env.CURSOR_API_KEY = saved;
  }
});

test("cancelFactoryRun: local run records a note, never touches the seam", async () => {
  const store = memStore();
  const fake = fakeCloud();
  store.appendEvent({
    entityKind: "issue",
    entityId: entityId("issue", 4106),
    kind: "dispatched",
    runId: "local-4106-1",
    payload: { backend: "local", runId: "local-4106-1", role: "worker" },
  });
  const outcome = await cancelFactoryRun(store, "local-4106-1", fake.cloud);
  assert.equal(outcome.ok, true);
  assert.match(outcome.message, /orchestrator owns local process control/);
  assert.deepEqual(fake.cancelled, []);
  assert.equal(events(store, "note").length, 1);
});

test("cancelFactoryRun: record-only dispatch (run_id column) is cancellable as local", async () => {
  const store = memStore();
  const fake = fakeCloud();
  store.appendEvent({
    entityKind: "issue",
    entityId: entityId("issue", 4106),
    kind: "dispatched",
    runId: "subagent-9kqfyw",
    payload: { role: "worker", model: "opus" },
  });
  const outcome = await cancelFactoryRun(store, "subagent-9kqfyw", fake.cloud);
  assert.equal(outcome.ok, true);
  assert.deepEqual(fake.cancelled, []);
});

test("cancelFactoryRun: unknown run id is an error result, not a throw", async () => {
  const store = memStore();
  const outcome = await cancelFactoryRun(store, "run-nobody", fakeCloud().cloud);
  assert.equal(outcome.ok, false);
  assert.match(outcome.message, /unknown run id/);
});

test("cancelFactoryRun: cursor run without a key reports not-configured, no seam call", async () => {
  const saved = process.env.CURSOR_API_KEY;
  delete process.env.CURSOR_API_KEY;
  try {
    const store = memStore();
    const fake = fakeCloud();
    dispatchCursorRun(store, "run-1", "bc-1");
    const outcome = await cancelFactoryRun(store, "run-1", fake.cloud);
    assert.equal(outcome.ok, false);
    assert.match(outcome.message, /CURSOR_API_KEY/);
    assert.deepEqual(fake.cancelled, []);
  } finally {
    if (saved !== undefined) process.env.CURSOR_API_KEY = saved;
  }
});

// --- Phase 3: local run tracking and the cancel marker drain ---

import { pollLocalRuns, drainCancelMarkers, reconcileCloudRuns, reapStaleLocalRuns } from "./runwatch.ts";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function localFixture(runId: string, state: string | null, output?: string): { roots: string[]; runDir: string } {
  const base = mkdtempSync(join(tmpdir(), "factory-localwatch-"));
  const root = join(base, "pi-subagents-test", "async-subagent-runs");
  const runDir = join(root, runId);
  mkdirSync(runDir, { recursive: true });
  if (state !== null) writeFileSync(join(runDir, "status.json"), JSON.stringify({ state }));
  if (output !== undefined) writeFileSync(join(runDir, "output-0.log"), output);
  return { roots: [root], runDir };
}

function dispatchLocalRun(store: Store, runId: string, recordOnly = false): void {
  store.appendEvent({
    entityKind: "issue",
    entityId: entityId("issue", 4106),
    kind: "dispatched",
    runId,
    payload: recordOnly ? { role: "worker", model: "opus" } : { backend: "local", runId, role: "worker" },
  });
}

test("pollLocalRuns: state change lands state_changed, terminal lands reported with log tail", async () => {
  const store = memStore();
  dispatchLocalRun(store, "run-loc-1");
  const { roots, runDir } = localFixture("run-loc-1", "running");

  await pollLocalRuns(store, { roots });
  let changes = events(store, "state_changed");
  assert.equal(changes.length, 1);
  assert.deepEqual(JSON.parse(changes[0].payload!), { runId: "run-loc-1", state: "running" });

  // No-change poll dedups.
  await pollLocalRuns(store, { roots });
  assert.equal(events(store, "state_changed").length, 1);

  // Terminal: complete with an output log.
  writeFileSync(join(runDir, "status.json"), JSON.stringify({ state: "complete" }));
  writeFileSync(join(runDir, "output-0.log"), "oracle green, PR opened");
  await pollLocalRuns(store, { roots });

  changes = events(store, "state_changed");
  assert.equal(changes.length, 2);
  assert.equal(JSON.parse(changes[1].payload!).state, "complete");
  const reports = events(store, "reported");
  assert.equal(reports.length, 1);
  assert.match(JSON.parse(reports[0].payload!).summary, /oracle green/);

  // Terminal runs leave the open set.
  await pollLocalRuns(store, { roots });
  assert.equal(events(store, "state_changed").length, 2);
});

test("pollLocalRuns: record-only dispatch (run_id column, no backend) is tracked", async () => {
  const store = memStore();
  dispatchLocalRun(store, "subagent-abc", true);
  const { roots } = localFixture("subagent-abc", "failed", "boom");
  await pollLocalRuns(store, { roots });
  assert.equal(JSON.parse(events(store, "state_changed")[0].payload!).state, "failed");
  assert.equal(events(store, "reported").length, 1);
});

test("pollLocalRuns: run id prefix matches the run directory", async () => {
  const store = memStore();
  dispatchLocalRun(store, "run-pfx");
  const base = mkdtempSync(join(tmpdir(), "factory-localwatch-"));
  const root = join(base, "pi-subagents-test", "async-subagent-runs");
  const runDir = join(root, "run-pfx-9f2aa1");
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, "status.json"), JSON.stringify({ state: "running" }));
  await pollLocalRuns(store, { roots: [root] });
  assert.equal(events(store, "state_changed").length, 1);
});

test("pollLocalRuns: missing or malformed status.json is skipped quietly", async () => {
  const store = memStore();
  dispatchLocalRun(store, "run-no-status");
  dispatchLocalRun(store, "run-bad-json");
  const { roots, runDir } = localFixture("run-no-status", null);
  mkdirSync(join(roots[0], "run-bad-json"), { recursive: true });
  writeFileSync(join(roots[0], "run-bad-json", "status.json"), "not json");
  await pollLocalRuns(store, { roots });
  assert.equal(events(store, "state_changed").length, 0);
  assert.ok(existsSync(runDir));
});

test("pollLocalRuns: cursor runs are not touched", async () => {
  const store = memStore();
  dispatchCursorRun(store, "run-c", "bc-9");
  const { roots } = localFixture("run-c", "complete");
  await pollLocalRuns(store, { roots });
  assert.equal(events(store, "state_changed").length, 0);
});

test("drainCancelMarkers: marker calls cancelFactoryRun and is deleted", async () => {
  const store = memStore();
  dispatchLocalRun(store, "local-1");
  const dir = mkdtempSync(join(tmpdir(), "factory-cancel-"));
  writeFileSync(join(dir, "local-1"), "");
  const fake = fakeCloud();

  const drained = await drainCancelMarkers(store, dir, fake.cloud);
  assert.equal(drained, 1);
  assert.equal(events(store, "note").length, 1);
  assert.equal(JSON.parse(events(store, "note")[0].payload!).action, "cancel");
  assert.ok(!existsSync(join(dir, "local-1")));
});

test("drainCancelMarkers: a bad marker is deleted anyway, never throws", async () => {
  const store = memStore();
  const dir = mkdtempSync(join(tmpdir(), "factory-cancel-"));
  writeFileSync(join(dir, "run-unknown"), "");
  const drained = await drainCancelMarkers(store, dir, fakeCloud().cloud);
  assert.equal(drained, 1);
  assert.equal(events(store, "note").length, 0);
  assert.ok(!existsSync(join(dir, "run-unknown")));
});

test("drainCancelMarkers: cursor marker cancels through the seam", async () => {
  const saved = process.env.CURSOR_API_KEY;
  process.env.CURSOR_API_KEY = "test-key";
  try {
    const store = memStore();
    dispatchCursorRun(store, "run-c9", "bc-9");
    const dir = mkdtempSync(join(tmpdir(), "factory-cancel-"));
    writeFileSync(join(dir, "run-c9"), "");
    const fake = fakeCloud();
    await drainCancelMarkers(store, dir, fake.cloud);
    assert.deepEqual(fake.cancelled, ["run-c9@bc-9"]);
    assert.ok(!existsSync(join(dir, "run-c9")));
  } finally {
    if (saved === undefined) delete process.env.CURSOR_API_KEY;
    else process.env.CURSOR_API_KEY = saved;
  }
});

test("drainCancelMarkers: missing dir is a quiet no-op", async () => {
  const store = memStore();
  const drained = await drainCancelMarkers(store, join(tmpdir(), "factory-cancel-does-not-exist"));
  assert.equal(drained, 0);
});

interface FetchStub {
  calls: Array<{ url: string; auth: string | null }>;
  respond: (url: string) => Response;
  install: () => void;
  restore: () => void;
}

/** Stubs global fetch and sets CURSOR_API_KEY. restore() undoes both. */
function fetchStub(respond: (url: string) => Response): FetchStub {
  const calls: Array<{ url: string; auth: string | null }> = [];
  const origFetch = globalThis.fetch;
  const savedKey = process.env.CURSOR_API_KEY;
  process.env.CURSOR_API_KEY = "test-key";
  return {
    calls,
    respond,
    install() {
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const headers = init?.headers as Record<string, string> | undefined;
        calls.push({ url, auth: headers?.Authorization ?? null });
        return respond(url);
      }) as typeof fetch;
    },
    restore() {
      globalThis.fetch = origFetch;
      if (savedKey === undefined) delete process.env.CURSOR_API_KEY;
      else process.env.CURSOR_API_KEY = savedKey;
    },
  };
}

test("pollCursorRuns: with an API key the REST status lands in the payload and drives transitions", async () => {
  const store = memStore();
  dispatchCursorRun(store, "run-1", "bc-1");
  let cloudStatus = "RUNNING";
  const stub = fetchStub(
    () => new Response(JSON.stringify({ status: cloudStatus, summary: "half done" }), { status: 200 }),
  );
  stub.install();
  try {
    await pollCursorRuns(store);
    let changes = events(store, "state_changed");
    assert.equal(changes.length, 1);
    let payload = JSON.parse(changes[0].payload!);
    assert.equal(payload.status, "running");
    assert.equal(payload.cursorStatus, "RUNNING");
    const runCalls = stub.calls.filter((c) => c.url === "https://api.cursor.com/v0/agents/bc-1");
    assert.equal(runCalls.length, 1);
    assert.equal(runCalls[0].auth, `Basic ${Buffer.from("test-key:").toString("base64")}`);
    // Plus one agents-list call for discovery.
    assert.ok(stub.calls.some((c) => c.url === "https://api.cursor.com/v0/agents"));

    cloudStatus = "FINISHED";
    await pollCursorRuns(store);
    changes = events(store, "state_changed");
    assert.equal(changes.length, 2);
    payload = JSON.parse(changes[1].payload!);
    assert.equal(payload.status, "finished");
    assert.equal(payload.cursorStatus, "FINISHED");
    const reports = events(store, "reported");
    assert.equal(reports.length, 1);
    assert.match(JSON.parse(reports[0].payload!).summary, /half done/);
  } finally {
    stub.restore();
  }
});

test("pollCursorRuns: ERROR and EXPIRED map to failed and close the run", async () => {
  const store = memStore();
  dispatchCursorRun(store, "run-1", "bc-1");
  const stub = fetchStub(() => new Response(JSON.stringify({ status: "ERROR" }), { status: 200 }));
  stub.install();
  try {
    await pollCursorRuns(store);
    const changes = events(store, "state_changed");
    assert.equal(changes.length, 1);
    const payload = JSON.parse(changes[0].payload!);
    assert.equal(payload.status, "failed");
    assert.equal(payload.cursorStatus, "ERROR");
    assert.equal(events(store, "reported").length, 1);
    // Terminal: a later poll fetches the run no more (the list call stays).
    await pollCursorRuns(store);
    assert.equal(stub.calls.filter((c) => c.url === "https://api.cursor.com/v0/agents/bc-1").length, 1);
  } finally {
    stub.restore();
  }
});

test("pollCursorRuns: without an API key only the cloud seam is used", async () => {
  const store = memStore();
  const fake = fakeCloud();
  dispatchCursorRun(store, "run-1", "bc-1");
  fake.snapshots.set("run-1", { status: "running" });
  const origFetch = globalThis.fetch;
  let fetchCalled = false;
  globalThis.fetch = async () => {
    fetchCalled = true;
    throw new Error("fetch must not run without a key");
  };
  try {
    await pollCursorRuns(store, fake.cloud);
    assert.equal(fetchCalled, false);
    assert.equal(events(store, "state_changed").length, 1);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("pollCursorRuns: a throwing fetch is swallowed and the run stays open", async () => {
  const store = memStore();
  dispatchCursorRun(store, "run-1", "bc-1");
  const stub = fetchStub(() => {
    throw new Error("network down");
  });
  stub.install();
  try {
    await pollCursorRuns(store);
    assert.equal(events(store, "state_changed").length, 0);
    // Still open: a healthy poll later lands the status.
    stub.restore();
    const healthy = fetchStub(() => new Response(JSON.stringify({ status: "RUNNING" }), { status: 200 }));
    healthy.install();
    try {
      await pollCursorRuns(store);
    } finally {
      healthy.restore();
    }
    assert.equal(events(store, "state_changed").length, 1);
  } finally {
    stub.restore();
  }
});

test("pollCursorRuns: notify fires on cursor status transitions", async () => {
  const store = memStore();
  dispatchCursorRun(store, "run-1", "bc-1");
  let cloudStatus = "RUNNING";
  const stub = fetchStub(() => new Response(JSON.stringify({ status: cloudStatus }), { status: 200 }));
  stub.install();
  try {
    const messages: string[] = [];
    await pollCursorRuns(store, undefined, (m) => messages.push(m));
    assert.deepEqual(messages, ["FACTORY cursor run run-1: dispatched -> running (RUNNING)"]);

    cloudStatus = "FINISHED";
    await pollCursorRuns(store, undefined, (m) => messages.push(m));
    assert.equal(messages.length, 2);
    assert.match(messages[1], /run-1: running -> finished \(FINISHED\)/);

    // Terminal: no more notifications.
    await pollCursorRuns(store, undefined, (m) => messages.push(m));
    assert.equal(messages.length, 2);
  } finally {
    stub.restore();
  }
});

test("pollLocalRuns: notify fires on local state transitions", async () => {
  const store = memStore();
  dispatchLocalRun(store, "run-loc-n");
  const { roots, runDir } = localFixture("run-loc-n", "running");
  const messages: string[] = [];
  await pollLocalRuns(store, { roots }, (m) => messages.push(m));
  assert.deepEqual(messages, ["FACTORY local run run-loc-n: dispatched -> running"]);

  writeFileSync(join(runDir, "status.json"), JSON.stringify({ state: "complete" }));
  await pollLocalRuns(store, { roots }, (m) => messages.push(m));
  assert.equal(messages.length, 2);
  assert.match(messages[1], /run-loc-n: running -> complete/);
});

test("pollCursorRuns: discovery registers factory cloud agents, deduped by id", async () => {
  const store = memStore();
  store.upsertPr({ number: 4421, branch: "factory/s1-4421-fix" });
  const agents = [
    { id: "bc-new", name: "fix double charge", status: "RUNNING", target: { branchName: "factory/s1-4421-fix" } },
    { id: "bc-issue", name: "investigate crash", status: "FINISHED", summary: "done", target: { branchName: "factory/s1-4099-crash" } },
    { id: "bc-other", name: "unrelated", status: "RUNNING", target: { branchName: "feature/x" } },
  ];
  const stub = fetchStub((url) =>
    url.endsWith("/agents")
      ? new Response(JSON.stringify({ agents }), { status: 200 })
      : new Response(JSON.stringify({ status: "RUNNING" }), { status: 200 }),
  );
  stub.install();
  try {
    await pollCursorRuns(store);
    const dispatched = events(store, "dispatched");
    assert.equal(dispatched.length, 2);
    // Branch matches a tracked PR: linked to the PR.
    assert.equal(dispatched[0].entity_id, "pr:4421");
    assert.equal(JSON.parse(dispatched[0].payload!).agentId, "bc-new");
    // No PR match: the branch slug links the issue.
    assert.equal(dispatched[1].entity_id, "issue:4099");
    // The terminal agent lands its status and a report, closing the run.
    const changes = events(store, "state_changed");
    assert.equal(JSON.parse(changes[0].payload!).cursorStatus, "RUNNING");
    assert.equal(JSON.parse(changes[1].payload!).cursorStatus, "FINISHED");
    assert.equal(events(store, "reported").length, 1);

    // Second poll: dedupe by agent id, nothing new lands.
    await pollCursorRuns(store);
    assert.equal(events(store, "dispatched").length, 2);
    assert.equal(events(store, "state_changed").length, 2);
  } finally {
    stub.restore();
  }
});

test("reconcileCloudRuns: terminal statuses reap open runs, unknown factory agents register", async () => {
  const store = memStore();
  dispatchCursorRun(store, "run-1", "bc-1");
  store.upsertPr({ number: 4421, branch: "factory/s1-4421-fix" });
  const stub = fetchStub(
    () =>
      new Response(
        JSON.stringify({
          agents: [
            { id: "bc-1", status: "FINISHED", summary: "oracle green" },
            { id: "bc-9", status: "RUNNING", target: { branchName: "factory/s1-4421-fix" } },
          ],
        }),
        { status: 200 },
      ),
  );
  stub.install();
  try {
    const first = await reconcileCloudRuns(store, "test-key");
    assert.deepEqual(first, { reaped: 1, discovered: 1 });
    assert.equal(JSON.parse(events(store, "state_changed")[0].payload!).status, "finished");
    assert.match(JSON.parse(events(store, "reported")[0].payload!).summary, /oracle green/);

    const again = await reconcileCloudRuns(store, "test-key");
    assert.deepEqual(again, { reaped: 0, discovered: 0 });
  } finally {
    stub.restore();
  }
});

test("reapStaleLocalRuns: terminal status.json lands, missing dir over 2h stops, fresh runs keep running", async () => {
  const store = memStore();
  dispatchLocalRun(store, "run-done");
  const { roots } = localFixture("run-done", "complete", "oracle green");
  const old = Date.now() - 3 * 60 * 60 * 1000;
  store.appendEvent({
    entityKind: "issue",
    entityId: entityId("issue", 4106),
    kind: "dispatched",
    runId: "run-ghost",
    ts: old,
    payload: { backend: "local", runId: "run-ghost" },
  });
  dispatchLocalRun(store, "run-fresh"); // no dir, but young: not stale

  const reaped = await reapStaleLocalRuns(store, { roots });
  assert.equal(reaped, 2);
  const changes = events(store, "state_changed");
  // run-ghost dispatched 3h ago sorts before run-done in ts order.
  assert.deepEqual(changes.map((e) => JSON.parse(e.payload!).state), ["stopped", "complete"]);
  assert.equal(events(store, "reported").length, 2);

  // Idempotent: a second sweep reaps nothing.
  assert.equal(await reapStaleLocalRuns(store, { roots }), 0);
});
