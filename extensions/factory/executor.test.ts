import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Executor } from "./executor.ts";
import { LocalExecutor, pickExecutor, defaultExecutor } from "./executor.ts";
import { CursorExecutor } from "./cursor.ts";
import { buildWorkerPrompt } from "./prompt.ts";
import { buildPlanPrompt } from "./planning.ts";
import type { WorkerTask } from "./tasks.ts";

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "factory-executor-test-"));
}

const task: WorkerTask = {
  issueNumber: 4106,
  role: "worker",
  branch: "factory/s1-4106-tracker-search-path",
  prompt: "Fix the issue.",
  model: "claude-opus-4.1",
  skills: ["formal-go", "pyramid-review"],
};

function assertConforms(name: string, executor: Executor): void {
  for (const method of ["dispatch", "wait", "cancel"] as const) {
    assert.equal(typeof executor[method], "function", `${name}.${method} must be a function`);
  }
}

test("Executor conformance: LocalExecutor and CursorExecutor expose dispatch/wait/cancel", () => {
  assertConforms("LocalExecutor", new LocalExecutor(join(tempDir(), "ledger.jsonl")));
  assertConforms("CursorExecutor", new CursorExecutor());
});

test("LocalExecutor: dispatch records intent and returns a local handle", async () => {
  const dir = tempDir();
  const executor = new LocalExecutor(join(dir, "ledger.jsonl"));
  const handle = await executor.dispatch(task);
  assert.equal(handle.backend, "local");
  assert.match(handle.id, /^local-4106-/);
});

test("LocalExecutor: wait reports pending while no run directory is associated", async () => {
  const executor = new LocalExecutor(join(tempDir(), "ledger.jsonl"));
  const handle = await executor.dispatch(task);
  const result = await executor.wait(handle);
  assert.equal(result.outcome, "pending");
  assert.match(result.evidence, /orchestrator/);
});

test("LocalExecutor: wait reads status and output from a tracked run directory", async () => {
  const dir = tempDir();
  const runDir = join(dir, "run-1");
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, "status.json"), JSON.stringify({ state: "complete" }));
  writeFileSync(join(runDir, "output-0.log"), "worker report: oracle green");

  const executor = new LocalExecutor(join(dir, "ledger.jsonl"));
  const handle = await executor.dispatch(task);
  executor.track(handle.id, runDir);
  const result = await executor.wait(handle);
  assert.equal(result.outcome, "completed");
  assert.match(result.evidence, /oracle green/);
});

test("LocalExecutor: wait maps a failed status to error", async () => {
  const dir = tempDir();
  const runDir = join(dir, "run-2");
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, "status.json"), JSON.stringify({ state: "failed" }));
  writeFileSync(join(runDir, "output-0.log"), "boom");

  const executor = new LocalExecutor(join(dir, "ledger.jsonl"));
  const handle = await executor.dispatch(task);
  executor.track(handle.id, runDir);
  const result = await executor.wait(handle);
  assert.equal(result.outcome, "error");
  assert.match(result.evidence, /boom/);
});

test("LocalExecutor: cancel is recorded and wait reports cancelled", async () => {
  const executor = new LocalExecutor(join(tempDir(), "ledger.jsonl"));
  const handle = await executor.dispatch(task);
  await executor.cancel(handle);
  const result = await executor.wait(handle);
  assert.equal(result.outcome, "cancelled");
});

test("CursorExecutor: dispatch without CURSOR_API_KEY throws the reason", async () => {
  const saved = process.env.CURSOR_API_KEY;
  delete process.env.CURSOR_API_KEY;
  try {
    const executor = new CursorExecutor({ repoUrl: "owner/repo" });
    await assert.rejects(executor.dispatch(task), /CURSOR_API_KEY is not set\./);
  } finally {
    if (saved !== undefined) process.env.CURSOR_API_KEY = saved;
  }
});

test("CursorExecutor: dispatch without a repo throws the reason", async () => {
  const executor = new CursorExecutor({ apiKey: "test-key", configPath: "/nonexistent/factory-config.json" });
  await assert.rejects(executor.dispatch(task), /No repo configured/);
});

test("CursorExecutor: a failing Agent.create throws, no fake handle", async () => {
  const { mock } = await import("node:test");
  mock.module("@cursor/sdk", {
    namedExports: {
      Agent: class {
        static async create(): Promise<never> {
          throw new Error("cloud rejected");
        }
      },
    },
  });
  const executor = new CursorExecutor({ repoUrl: "owner/repo", apiKey: "test-key" });
  await assert.rejects(executor.dispatch(task), /Cursor dispatch failed: cloud rejected/);
});

test("buildWorkerPrompt: required sections and inline skill names", () => {
  const prompt = buildWorkerPrompt(task, "Issue body excerpt.", "Shared stream brief.");
  for (const section of [
    "REPRODUCE FIRST",
    "ROOT CAUSE IN WRITING",
    "BEST FIX",
    "PROVE IT",
    "STYLE",
    "GIT",
    "REPORT",
    "Relevant skills:",
    "Shared stream brief.",
    "Issue body excerpt.",
    "#4106",
    task.branch,
  ]) {
    assert.ok(prompt.includes(section), `prompt must include: ${section}`);
  }
  for (const skill of task.skills) {
    assert.ok(prompt.includes(`- ${skill}`), `prompt must inline skill: ${skill}`);
  }
});

test("buildPlanPrompt: skeleton, falsifiable claims, and oracles sections", () => {
  const prompt = buildPlanPrompt({ number: 4106, title: "privilege escalation", body: "Body text." });
  for (const section of ["ROOT CAUSE HYPOTHESIS", "SKELETON", "FALSIFIABLE CLAIMS", "ORACLES", "FIX SHAPE", "RISKS", "#4106", "Body text."]) {
    assert.ok(prompt.includes(section), `plan prompt must include: ${section}`);
  }
});

test("pickExecutor: auto selects by CURSOR_API_KEY, explicit choices construct that backend", () => {
  const saved = process.env.CURSOR_API_KEY;

  process.env.CURSOR_API_KEY = "test-key";
  assert.ok(defaultExecutor() instanceof CursorExecutor, "key set -> CursorExecutor");
  assert.ok(pickExecutor("auto") instanceof CursorExecutor);
  assert.ok(pickExecutor() instanceof CursorExecutor);

  delete process.env.CURSOR_API_KEY;
  assert.ok(defaultExecutor() instanceof LocalExecutor, "key unset -> LocalExecutor");
  assert.ok(pickExecutor("auto") instanceof LocalExecutor);

  assert.ok(pickExecutor("cursor") instanceof CursorExecutor, "forced cursor even without a key");
  assert.ok(pickExecutor("local") instanceof LocalExecutor);

  if (saved !== undefined) process.env.CURSOR_API_KEY = saved;
});
