/**
 * Tests for the enable toggle: default ON, off stops the line, on syncs
 * immediately, and the dashboard footer reflects the state.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "./store.ts";
import { isFactoryEnabled, setFactoryEnabled } from "./enable.ts";
import { buildDashboard } from "./commands.ts";
import type { FactoryConfig } from "./config.ts";
import type { GhRunner } from "./sync.ts";

function memStore(): Store {
  return new Store(":memory:");
}

const CFG: FactoryConfig = { trackerIssues: [], repo: "acme/widgets", pollSeconds: 60 };

const FAKE_PR_LIST = JSON.stringify([
  { number: 4242, headRefName: "factory/s1-4106-fix", headRefOid: "abc", isDraft: true, body: "Refs #4106", state: "OPEN", reviewDecision: "" },
  { number: 4300, headRefName: "feature/unrelated", headRefOid: "def", isDraft: false, body: "", state: "OPEN", reviewDecision: "" },
]);

const fakeGh: GhRunner = async (args) => {
  const cmd = args.join(" ");
  if (cmd.includes("--state merged")) return "[]";
  if (cmd.startsWith("pr list")) return FAKE_PR_LIST;
  return null;
};

test("default is ON when no enable event exists", () => {
  assert.equal(isFactoryEnabled(memStore()), true);
});

test("off records the toggle, skips sync, and the dashboard shows FACTORY OFF", async () => {
  const store = memStore();
  const result = await setFactoryEnabled(store, false);
  assert.equal(result, null);
  assert.equal(isFactoryEnabled(store), false);

  const row = store.latestEvent("factory", "factory", "state_changed");
  assert.equal(JSON.parse(row!.payload!).enabled, false);
  assert.match(buildDashboard(store), /FACTORY OFF/);
});

test("on records the toggle, syncs immediately, returns counts, dashboard shows FACTORY ON", async () => {
  const store = memStore();
  await setFactoryEnabled(store, false);
  const result = await setFactoryEnabled(store, true, { gh: fakeGh, cfg: CFG });

  assert.deepEqual(result, { issues: 0, prs: 1, linked: 0 });
  assert.equal(isFactoryEnabled(store), true);
  assert.ok(store.getPr(4242), "sync upserted the factory PR");
  assert.equal(store.getPr(4300), undefined, "non-factory PRs stay out");
  assert.match(buildDashboard(store), /FACTORY ON/);
});

test("on without a configured repo returns zero counts, never throws", async () => {
  const store = memStore();
  const result = await setFactoryEnabled(store, true, {
    gh: fakeGh,
    cfg: { trackerIssues: [], repo: null, pollSeconds: 60 },
  });
  assert.deepEqual(result, { issues: 0, prs: 0, linked: 0 });
  assert.equal(isFactoryEnabled(store), true);
});
