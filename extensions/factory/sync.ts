import { entityId, type Store } from "./store.ts";
import type { FactoryConfig } from "./config.ts";

/** GhRunner matches the watcher's injectable shell seam for GitHub calls. */
export type GhRunner = (args: string[]) => Promise<string | null>;

export interface SyncResult {
  issues: number;
  prs: number;
  linked: number;
}

interface SubIssue {
  number: number;
  title: string;
  state: string;
  labels: Array<{ name: string }>;
}

interface OpenPr {
  number: number;
  title: string;
  headRefName: string;
  headRefOid: string;
  isDraft: boolean;
  body: string;
  baseRefName: string;
  state: string;
  reviewDecision: string;
  reviewRequests: Array<{ login?: string }>;
}

interface MergedPr {
  number: number;
  title: string;
  baseRefName: string;
  headRefName: string;
  mergedAt: string;
}

const REFS_RE = /(?:refs|fixes|closes|resolves)\s+#(\d+)/gi;

/** sync pulls the tracker sub-issues and the open factory/* PRs from GitHub
 * and upserts them into the store. The store is built from the source of
 * truth, never from hand-written state. Idempotent: safe to run every poll.
 */
export async function syncFromGitHub(store: Store, cfg: FactoryConfig, gh: GhRunner): Promise<SyncResult> {
  if (!cfg.repo) return { issues: 0, prs: 0, linked: 0 };
  const repo = cfg.repo;
  let issueCount = 0;
  let prCount = 0;
  let linked = 0;

  for (const tracker of cfg.trackerIssues) {
    const raw = await gh(["api", `repos/${repo}/issues/${tracker}/sub_issues`, "--paginate", "--jq", ".[] | {number, title, state, labels: [.labels[]?.name]}"]);
    if (raw === null) continue;
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const sub = JSON.parse(trimmed) as SubIssue;
      const existing = store.getIssue(sub.number);
      // Closed sub-issues are only upserted when already tracked: the state
      // column feeds the Linear Done mapping, but a closed issue never
      // enters the board as new work.
      if (sub.state !== "open" && !existing) continue;
      store.upsertIssue({
        number: sub.number,
        title: sub.title,
        severity: sub.labels.find((l) => l.name === "launch-blocker") ? "launch-blocker" : (sub.labels[0]?.name ?? undefined),
        state: sub.state,
      });
      if (!existing) {
        store.appendEvent({
          entityKind: "issue",
          entityId: entityId("issue", sub.number),
          kind: "registered",
          actor: "factory-sync",
          payload: { tracker, title: sub.title },
        });
      }
      issueCount++;
    }
  }

  // reviewRequests rides the same list call: no per-PR queries.
  const prRaw = await gh(["pr", "list", "--repo", repo, "--author", "@me", "--state", "open", "--json", "number,title,headRefName,headRefOid,isDraft,body,baseRefName,state,reviewDecision,reviewRequests"]);
  if (prRaw === null) return { issues: issueCount, prs: prCount, linked };
  for (const pr of JSON.parse(prRaw) as OpenPr[]) {
    if (!pr.headRefName.startsWith("factory/")) continue;
    // Derive the stream from the branch prefix factory/<stream>-... so
    // streams come from the branch reality, not from registration.
    const m = /^factory\/([a-z0-9]+)-/.exec(pr.headRefName);
    let streamId: number | null = null;
    if (m) {
      streamId = store.upsertStream({ name: m[1], stackRoot: pr.headRefName }).id;
    }
    store.upsertPr({
      number: pr.number,
      streamId,
      branch: pr.headRefName,
      headOid: pr.headRefOid,
      draft: pr.isDraft,
      title: pr.title,
      body: pr.body,
      baseRef: pr.baseRefName,
      state: pr.state.toLowerCase(),
      isDraft: pr.isDraft,
      reviewDecision: pr.reviewDecision.toLowerCase(),
      reviewRequests: (pr.reviewRequests ?? []).map((r) => r.login).filter((l): l is string => !!l),
    });
    prCount++;
    REFS_RE.lastIndex = 0;
    for (const m of pr.body.matchAll(REFS_RE)) {
      const issueNumber = Number(m[1]);
      if (!store.getIssue(issueNumber)) continue;
      store.upsertPr({ number: pr.number, issueNumber });
      linked++;
    }
  }

  // Merge detection is one list call for every factory PR, never per-PR.
  // The watcher's merge-close step reads the stored state from here.
  const mergedRaw = await gh([
    "pr", "list", "--repo", repo, "--state", "merged", "--search", "head:factory/",
    "--json", "number,title,baseRefName,headRefName,mergedAt", "--limit", "50",
  ]);
  if (mergedRaw !== null) {
    for (const pr of JSON.parse(mergedRaw) as MergedPr[]) {
      if (!pr.headRefName.startsWith("factory/")) continue;
      store.upsertPr({
        number: pr.number,
        title: pr.title,
        branch: pr.headRefName,
        baseRef: pr.baseRefName,
        state: "merged",
        mergedAt: pr.mergedAt,
      });
    }
  }

  return { issues: issueCount, prs: prCount, linked };
}
