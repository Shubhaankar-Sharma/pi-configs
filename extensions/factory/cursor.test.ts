// CursorExecutor against a stubbed @cursor/sdk. Requires
// --experimental-test-module-mocks. The stub lives in test/cursor-sdk-stub.ts.
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { Agent, resetStub, stubState } from "./cursor-sdk-stub.ts";
import type { WorkerTask } from "./tasks.ts";

mock.module("@cursor/sdk", { namedExports: { Agent } });

const { CursorExecutor } = await import("./cursor.ts");

const task: WorkerTask = {
  issueNumber: 4106,
  role: "worker",
  branch: "factory/s1-4106-tracker-search-path",
  prompt: "Fix the issue. Relevant skills: formal-go.",
  model: "claude-opus-4.1",
  skills: ["formal-go"],
};

function executor(waitTimeoutMs?: number): InstanceType<typeof CursorExecutor> {
  resetStub();
  return new CursorExecutor({
    apiKey: "test-key",
    repoUrl: "planetscale/neki",
    waitTimeoutMs,
  });
}

test("dispatch creates a cloud agent on the task branch and sends the prompt", async () => {
  const handle = await executor().dispatch(task);
  assert.equal(handle.backend, "cursor");
  assert.equal(handle.id, "run-stub-1");

  assert.equal(stubState.createArgs.length, 1);
  const args = stubState.createArgs[0] as {
    apiKey: string;
    model: { id: string };
    cloud: { repos: Array<{ url: string; startingRef: string }> };
  };
  assert.equal(args.apiKey, "test-key");
  // role=worker maps to the Cursor model id, not the pi pin in task.model
  assert.equal(args.model.id, "composer-2.5");
  assert.equal(args.cloud.repos[0].url, "https://github.com/planetscale/neki");
  assert.equal(args.cloud.repos[0].startingRef, task.branch);
  assert.deepEqual(stubState.sentPrompts, [task.prompt]);
});

test("dispatch falls back to task.model for an unknown role", async () => {
  const ex = executor();
  await ex.dispatch({ ...task, role: "scout" });
  const args = stubState.createArgs[0] as { model: { id: string } };
  assert.equal(args.model.id, "claude-opus-4.1");
});

test("wait maps a finished run to outcome + evidence with the PR url", async () => {
  const ex = executor();
  stubState.behaviour = {
    result: {
      status: "finished",
      result: "oracle green, PR opened",
      git: { branches: [{ repoUrl: "https://github.com/planetscale/neki", prUrl: "https://github.com/planetscale/neki/pull/4242" }] },
    },
  };
  const handle = await ex.dispatch(task);
  const result = await ex.wait(handle);
  assert.equal(result.outcome, "finished");
  assert.match(result.evidence, /oracle green/);
  assert.match(result.evidence, /pull\/4242/);
  const [runId, opts] = stubState.getRunArgs[0] as [string, { runtime: string; agentId: string }];
  assert.equal(runId, handle.id);
  assert.equal(opts.runtime, "cloud");
  assert.equal(opts.agentId, "bc-stub-1");
});

test("wait maps an errored run and includes the error message", async () => {
  const ex = executor();
  stubState.behaviour = { result: { status: "error", error: { message: "agent crashed" } } };
  const handle = await ex.dispatch(task);
  const result = await ex.wait(handle);
  assert.equal(result.outcome, "error");
  assert.match(result.evidence, /agent crashed/);
});

test("wait times out instead of hanging forever", async () => {
  const ex = executor(50);
  stubState.behaviour = { hang: true };
  const handle = await ex.dispatch(task);
  const result = await ex.wait(handle);
  assert.equal(result.outcome, "timeout");
});

test("cancel cancels the cloud run, best-effort", async () => {
  const ex = executor();
  const handle = await ex.dispatch(task);
  await ex.cancel(handle);
  assert.deepEqual(stubState.cancelled, [handle.id]);
});

test("wait on an unknown handle reports a clear error", async () => {
  const result = await executor().wait({ id: "run-nobody", backend: "cursor" });
  assert.equal(result.outcome, "error");
  assert.match(result.evidence, /Unknown Cursor run id/);
});
