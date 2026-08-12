// demo.ts — the proof run for the factory execution layer.
// Usage: node demo.ts
import { LocalExecutor } from "./executor.ts";
import { CursorExecutor } from "./cursor.ts";
import { buildWorkerPrompt } from "./prompt.ts";
import { buildPlanPrompt } from "./planning.ts";
import { join } from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import type { WorkerTask } from "./tasks.ts";

const task: WorkerTask = {
  issueNumber: 4106,
  role: "worker",
  branch: "factory/s1-4106-tracker-search-path",
  prompt: "",
  model: "claude-opus-4.1",
  skills: ["formal-go", "pyramid-review"],
};
task.prompt = buildWorkerPrompt(task, "Scout digest: admin pool never sets search_path.", "Stream s1: schema-tracker bug family.");

console.log("=== 1. LocalExecutor dispatch (records intent, returns handle) ===");
const local = new LocalExecutor(join(mkdtempSync(join(tmpdir(), "factory-demo-")), "ledger.jsonl"));
const localHandle = await local.dispatch(task);
console.log("handle:", JSON.stringify(localHandle));
const localResult = await local.wait(localHandle);
console.log("wait:", JSON.stringify(localResult, null, 2));

console.log("\n=== 2. CursorExecutor without CURSOR_API_KEY (clean not-configured) ===");
delete process.env.CURSOR_API_KEY;
const cursor = new CursorExecutor({ repoUrl: "planetscale/neki" });
const cursorHandle = await cursor.dispatch(task);
console.log("handle:", JSON.stringify(cursorHandle));
const cursorResult = await cursor.wait(cursorHandle);
console.log("wait:", JSON.stringify(cursorResult, null, 2));

console.log("\n=== 3. Worker prompt (skills section inlined) ===");
console.log(task.prompt);

console.log("\n=== 4. Plan prompt (architect brief) ===");
console.log(buildPlanPrompt({ number: 4106, title: "privilege escalation via unqualified schema-change tracker", body: "PoC in issue body." }));

console.log("\n=== 5. /factory runs fleet view (one active, one finished with prUrl) ===");
const { Store } = await import("./store.ts");
const { buildRuns } = await import("./commands.ts");
const demoStore = new Store(":memory:");
const now = Date.now();
demoStore.appendEvent({
  entityKind: "issue", entityId: "issue:4106", kind: "dispatched", runId: "run-aaa", ts: now - 12 * 60_000,
  payload: { backend: "cursor", runId: "run-aaa", agentId: "bc-aaa", role: "worker", model: "composer-2.5" },
});
demoStore.appendEvent({
  entityKind: "issue", entityId: "issue:4106", kind: "state_changed", runId: "run-aaa", ts: now - 11 * 60_000,
  payload: { runId: "run-aaa", status: "running" },
});
demoStore.appendEvent({
  entityKind: "issue", entityId: "issue:4077", kind: "dispatched", runId: "run-bbb", ts: now - 3 * 3_600_000,
  payload: { backend: "cursor", runId: "run-bbb", agentId: "bc-bbb", role: "reviewer", model: "gpt-5.5" },
});
demoStore.appendEvent({
  entityKind: "issue", entityId: "issue:4077", kind: "state_changed", runId: "run-bbb", ts: now - 2 * 3_600_000,
  payload: { runId: "run-bbb", status: "finished", prUrl: "https://github.com/planetscale/neki/pull/4242" },
});
console.log(buildRuns(demoStore, now));
demoStore.close();

console.log("\n=== 6. enable toggle: disabled means the poll body is a no-op ===");
const { isFactoryEnabled, setFactoryEnabled } = await import("./enable.ts");
{
  const s = new Store(":memory:");
  console.log("default:", isFactoryEnabled(s) ? "ON" : "OFF");
  await setFactoryEnabled(s, false);
  const enabled = isFactoryEnabled(s);
  console.log("after off:", enabled ? "ON" : "OFF");
  // index.ts gates on exactly this: if (isFactoryEnabled(store)) { watcher/cursor/local polls }
  console.log("poll would run:", enabled, "-> poll is a no-op while OFF");

  console.log("\n=== 7. enabled -> immediate sync counts (fake gh) ===");
  const sync = await setFactoryEnabled(s, true, {
    cfg: { trackerIssues: [], repo: "acme/widgets", pollSeconds: 60 },
    gh: async (args) => args.join(" ").startsWith("pr list")
      ? JSON.stringify([{ number: 4242, headRefName: "factory/s1-4106-x", headRefOid: "abc", isDraft: true, body: "Refs #4106" }])
      : null,
  });
  console.log("post-sync counts:", JSON.stringify(sync), "| factory:", isFactoryEnabled(s) ? "ON" : "OFF");
  s.close();
}

console.log("\n=== 8. local run marker -> state change event ===");
const { pollLocalRuns, drainCancelMarkers } = await import("./runwatch.ts");
const { mkdirSync, writeFileSync, existsSync } = await import("node:fs");
{
  const s = new Store(":memory:");
  s.appendEvent({ entityKind: "issue", entityId: "issue:4106", kind: "dispatched", runId: "run-demo-loc", payload: { backend: "local", runId: "run-demo-loc", role: "worker" } });
  const base = mkdtempSync(join(tmpdir(), "factory-demo-local-"));
  const root = join(base, "pi-subagents-test", "async-subagent-runs");
  mkdirSync(join(root, "run-demo-loc"), { recursive: true });
  writeFileSync(join(root, "run-demo-loc", "status.json"), JSON.stringify({ state: "complete" }));
  writeFileSync(join(root, "run-demo-loc", "output-0.log"), "oracle green, draft PR opened");
  await pollLocalRuns(s, { roots: [root] });
  const rows = s.db.prepare("SELECT kind, payload FROM events WHERE kind IN ('state_changed','reported')").all();
  for (const r of rows as Array<{ kind: string; payload: string }>) console.log(`${r.kind}: ${r.payload}`);

  console.log("\n=== 9. cancel marker file -> cancelFactoryRun runs, marker deleted ===");
  const cancelDir = mkdtempSync(join(tmpdir(), "factory-demo-cancel-"));
  writeFileSync(join(cancelDir, "run-demo-loc"), "");
  console.log("marker exists before drain:", existsSync(join(cancelDir, "run-demo-loc")));
  const drained = await drainCancelMarkers(s, cancelDir);
  const note = s.db.prepare("SELECT payload FROM events WHERE kind = 'note'").all() as Array<{ payload: string }>;
  console.log("markers drained:", drained, "| marker exists after:", existsSync(join(cancelDir, "run-demo-loc")));
  console.log("note event:", note[0]?.payload);
  s.close();
}
