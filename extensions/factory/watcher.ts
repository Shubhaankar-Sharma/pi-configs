/**
 * Factory watcher. Polls gh for every known PR, records state changes as
 * events, and hands notifications to a callback. The extension wires that
 * callback to pi.sendUserMessage as followUp messages.
 *
 * Every gh call goes through the injected GhRunner. Tests inject a fake.
 * Dedup rule: never re-notify for an event already in the store.
 */

import { execFile } from "node:child_process";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { entityId, Store } from "./store.ts";
import type { FactoryConfig } from "./config.ts";

export interface GhRunner {
  (args: string[]): Promise<string | null>;
  /** True when the last failure was a 403/429 rate limit. Set by the runner. */
  rateLimited?: boolean;
}

/**
 * Runs gh with a 20s timeout. Returns trimmed stdout, or null on failure.
 * gh api graphql exits 1 on partial GraphQL errors but still prints the data;
 * a non-empty stdout is therefore returned even when gh exits non-zero.
 */
export const defaultGh: GhRunner = (args) =>
  new Promise((resolve) => {
    execFile("gh", args, { timeout: 20_000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      defaultGh.rateLimited = !!err && /rate limit|403|429/i.test(`${stderr ?? ""}\n${err.message}`);
      const out = stdout.trim();
      resolve(err && !out ? null : out);
    });
  });

const LOG_CAP = 1000;
const BODY_CAP = 400;
const BOT_MARKERS = ["codex", "cursor", "bugbot"];

export function isBotLogin(login: string): boolean {
  const lower = login.toLowerCase();
  return lower.endsWith("[bot]") || BOT_MARKERS.some((m) => lower.includes(m));
}

/** info toasts in the TUI; action lands as a followUp message. */
export type NotifyLevel = "info" | "action";

export interface WatchEvent {
  kind: "ci_red" | "ci_green" | "bot_review" | "human_review";
  prNumber: number;
  message: string | null;
  level: NotifyLevel;
}

/** Verdicts that demand a response page as action; the rest are informational. */
function reviewLevel(verdict: string): NotifyLevel {
  return verdict === "CHANGES_REQUESTED" || verdict === "COMMENTED" || verdict === "comment" ? "action" : "info";
}

/**
 * Builds the poll notify callback. Actionable events steer so a busy session
 * cannot queue them behind a running turn; sendUserMessage always triggers
 * a turn (its contract has no triggerTurn). Informational transitions toast
 * through ui.notify when a UI is attached and are dropped headless, where
 * the TUI shows the same events.
 */
export function buildNotifier(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
): (message: string, level: NotifyLevel) => void {
  return (message, level) => {
    if (level === "info") {
      if (ctx.hasUI) ctx.ui.notify(message, "info");
      return;
    }
    pi.sendUserMessage(message, { deliverAs: "steer" });
  };
}

interface GhPrListEntry {
  number: number;
  headRefName: string;
  headRefOid: string;
  isDraft: boolean;
}

interface GhCheck {
  name: string;
  state: string;
  link?: string;
}

/** Extracts the Actions run id from a check link, when present. */
function runIdFromLink(link: string | undefined): string | null {
  const match = link?.match(/\/actions\/runs\/(\d+)/);
  return match ? match[1] : null;
}

interface GhReview {
  author?: { login?: string };
  state?: string;
  body?: string;
  submittedAt?: string;
}

interface GhComment {
  author?: { login?: string };
  body?: string;
  createdAt?: string;
}

const CHECK_FAILURE = new Set(["FAILURE", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"]);

interface GqlCheckNode {
  name?: string;
  status?: string;
  conclusion?: string | null;
  detailsUrl?: string;
  context?: string;
  state?: string;
  targetUrl?: string;
}

interface GqlPrNode {
  state: string;
  isDraft: boolean;
  reviewDecision: string | null;
  mergedAt: string | null;
  merged: boolean;
  headRefName: string;
  baseRefName: string;
  title: string;
  body: string;
  reviews?: { nodes?: GhReview[] };
  comments?: { nodes?: GhComment[] };
  commits?: {
    nodes?: Array<{
      commit?: {
        statusCheckRollup?: { state?: string; contexts?: { nodes?: GqlCheckNode[] } } | null;
      };
    }>;
  };
}

const PR_FIELDS = `state isDraft reviewDecision mergedAt merged headRefName baseRefName title body
reviews(last: 20) { nodes { author { login } state submittedAt body } }
comments(last: 20) { nodes { author { login } createdAt body } }
commits(last: 1) { nodes { commit { statusCheckRollup { state contexts(first: 50) { nodes {
  ... on CheckRun { name status conclusion detailsUrl }
  ... on StatusContext { context state targetUrl }
} } } } } }`;

/** One query for every tracked PR. Aliases: pr4419: pullRequest(number: 4419). */
function buildPrQuery(owner: string, name: string, numbers: number[]): string {
  const aliases = numbers.map((n) => `pr${n}: pullRequest(number: ${n}) { ${PR_FIELDS} }`).join("\n");
  return `query { repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) {\n${aliases}\n} }`;
}

/** Maps GraphQL check contexts onto the gh pr checks shape the CI logic uses. */
function checksFromNode(node: GqlPrNode): GhCheck[] {
  const rollup = node.commits?.nodes?.[0]?.commit?.statusCheckRollup;
  if (!rollup) return [];
  const checks: GhCheck[] = [];
  for (const c of rollup.contexts?.nodes ?? []) {
    if (c.name !== undefined) {
      checks.push({ name: c.name, state: c.conclusion ?? c.status ?? "", link: c.detailsUrl });
    } else if (c.context !== undefined) {
      checks.push({ name: c.context, state: c.state ?? "", link: c.targetUrl });
    }
  }
  if (checks.length === 0 && rollup.state) {
    checks.push({ name: "statusCheckRollup", state: rollup.state });
  }
  return checks;
}

function cap(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/**
 * One watcher instance per session. busy guards against overlapping polls
 * when a gh call outlasts the poll interval.
 */
const MAX_BACKOFF_MS = 15 * 60 * 1000;
const CALL_WARN_THRESHOLD = 5;

export class Watcher {
  private busy = false;
  private store: Store;
  private gh: GhRunner;
  private cfg: FactoryConfig;
  private ghCalls = 0;
  private lastRateLimited = false;
  private backoffMs = 0;
  private backoffUntil = 0;

  constructor(store: Store, gh: GhRunner, cfg: FactoryConfig) {
    this.store = store;
    this.cfg = cfg;
    // Rate discipline: a poll costs discovery calls plus one GraphQL query.
    // The counter is the tripwire: anything over CALL_WARN_THRESHOLD means
    // a per-PR path crept back in (or the REST fallback fired).
    this.gh = async (args) => {
      this.ghCalls++;
      const out = await gh(args);
      this.lastRateLimited = gh.rateLimited === true;
      return out;
    };
  }

  /** Doubles the wait between polls on each rate limit, capped at 15 minutes. */
  private applyBackoff(): void {
    const base = this.cfg.pollSeconds * 1000;
    this.backoffMs = Math.min(this.backoffMs === 0 ? base * 2 : this.backoffMs * 2, MAX_BACKOFF_MS);
    this.backoffUntil = Date.now() + this.backoffMs;
  }

  /** Resolves the repo slug: config first, then gh in cwd. */
  async repo(): Promise<string | null> {
    if (this.cfg.repo) return this.cfg.repo;
    const raw = await this.gh(["repo", "view", "--json", "nameWithOwner"]);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as { nameWithOwner?: string };
      return parsed.nameWithOwner ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Discovers PRs to watch: store rows, open factory/* branches by @me,
   * and PRs linked from the configured tracker issues. New discoveries
   * land as upserts plus registered events.
   */
  async discover(repo: string): Promise<number[]> {
    const numbers = new Set<number>(this.store.listPrs().map((p) => p.number));

    const mine = await this.gh([
      "pr",
      "list",
      "--author",
      "@me",
      "--state",
      "open",
      "--json",
      "number,headRefName,headRefOid,isDraft",
    ]);
    if (mine) {
      try {
        for (const pr of JSON.parse(mine) as GhPrListEntry[]) {
          if (!pr.headRefName.startsWith("factory/")) continue;
          if (this.registerPr(repo, pr)) numbers.add(pr.number);
        }
      } catch {
        // malformed gh output; skip this source
      }
    }

    for (const issueNumber of this.cfg.trackerIssues) {
      const raw = await this.gh([
        "issue",
        "view",
        String(issueNumber),
        "--json",
        "title,body,comments",
      ]);
      if (!raw) continue;
      try {
        const issue = JSON.parse(raw) as {
          title?: string;
          body?: string;
          comments?: Array<{ body?: string }>;
        };
        if (!this.store.getIssue(issueNumber)) {
          this.store.upsertIssue({ number: issueNumber, title: issue.title });
          this.store.appendEvent({
            entityKind: "issue",
            entityId: entityId("issue", issueNumber),
            kind: "registered",
            actor: "watcher",
            payload: { title: issue.title, source: "tracker" },
          });
        }
        const texts = [issue.body ?? "", ...(issue.comments ?? []).map((c) => c.body ?? "")];
        const urlRe = new RegExp(
          `https://github\\.com/${repo.replace("/", "\\/")}/pull/(\\d+)`,
          "g",
        );
        for (const text of texts) {
          for (const match of text.matchAll(urlRe)) {
            const prNumber = Number(match[1]);
            const view = await this.gh([
              "pr",
              "view",
              String(prNumber),
              "--json",
              "number,headRefName,headRefOid,isDraft",
            ]);
            if (!view) continue;
            try {
              const pr = JSON.parse(view) as GhPrListEntry;
              if (this.registerPr(repo, pr)) numbers.add(pr.number);
            } catch {
              // skip malformed pr view
            }
          }
        }
      } catch {
        // skip malformed issue view
      }
    }

    return [...numbers].sort((a, b) => a - b);
  }

  /** Upserts a PR and emits registered on first sight. Returns true when known. */
  private registerPr(repo: string, pr: GhPrListEntry): boolean {
    const isNew = !this.store.getPr(pr.number);
    this.store.upsertPr({
      number: pr.number,
      branch: pr.headRefName,
      headOid: pr.headRefOid,
      draft: pr.isDraft,
    });
    if (isNew) {
      this.store.appendEvent({
        entityKind: "pr",
        entityId: entityId("pr", pr.number),
        kind: "registered",
        actor: "watcher",
        payload: { repo, branch: pr.headRefName, source: "discovery" },
      });
    }
    return true;
  }

  /**
   * Polls once. Returns the state changes found. Notifications for new
   * problems go to onNotify, one message per event.
   */
  async poll(onNotify?: (message: string, level: NotifyLevel) => void): Promise<WatchEvent[]> {
    if (this.busy) return [];
    if (Date.now() < this.backoffUntil) return [];
    this.busy = true;
    this.ghCalls = 0;
    try {
      const repo = await this.repo();
      if (!repo) {
        if (this.lastRateLimited) {
          this.applyBackoff();
          onNotify?.(`factory watcher: gh rate limited; backing off ${Math.round(this.backoffMs / 1000)}s`, "info");
        }
        return [];
      }
      const prNumbers = await this.discover(repo);
      const events: WatchEvent[] = [];
      // One GraphQL query covers meta, CI, and reviews for every tracked PR.
      // A total failure falls back to the per-PR REST path for this one poll.
      const nodes = await this.fetchPrNodes(repo, prNumbers);
      if (nodes) {
        for (const prNumber of prNumbers) {
          const node = nodes.get(prNumber);
          if (!node) continue; // partial GraphQL error: skip this PR, keep the rest
          this.upsertFromNode(prNumber, node);
          events.push(...(await this.ciEventsFromChecks(repo, prNumber, checksFromNode(node))));
          events.push(...this.reviewEventsFromData(repo, prNumber, node.reviews?.nodes ?? [], node.comments?.nodes ?? []));
        }
      } else {
        for (const prNumber of prNumbers) {
          await this.refreshMeta(prNumber);
          events.push(...(await this.checkCi(repo, prNumber)));
          events.push(...(await this.checkReviews(repo, prNumber)));
        }
      }
      const mergeMessages = await this.checkMerges();
      if (this.lastRateLimited) {
        this.applyBackoff();
        onNotify?.(`factory watcher: gh rate limited; backing off ${Math.round(this.backoffMs / 1000)}s`, "info");
      } else {
        this.backoffMs = 0;
        this.backoffUntil = 0;
      }
      if (onNotify) {
        for (const event of events) {
          if (event.message) onNotify(event.message, event.level);
        }
        for (const message of mergeMessages) onNotify(message, "info");
      }
      return events;
    } finally {
      if (this.ghCalls > CALL_WARN_THRESHOLD) {
        console.warn(`factory watcher: ${this.ghCalls} gh calls in one poll; expected at most discovery plus one GraphQL query`);
      }
      this.busy = false;
    }
  }

  /**
   * Fetches every tracked PR in one GraphQL call. Returns null when the call
   * itself fails outright (network, 403): the caller runs the REST fallback
   * for one poll. Partial errors leave null nodes, which callers skip.
   */
  private async fetchPrNodes(repo: string, numbers: number[]): Promise<Map<number, GqlPrNode> | null> {
    if (numbers.length === 0) return new Map();
    const [owner, name] = repo.split("/");
    const raw = await this.gh(["api", "graphql", "-f", `query=${buildPrQuery(owner, name, numbers)}`]);
    if (raw === null) return null;
    try {
      const parsed = JSON.parse(raw) as { data?: { repository?: Record<string, GqlPrNode | null> } };
      const repository = parsed.data?.repository;
      if (!repository) return null;
      const nodes = new Map<number, GqlPrNode>();
      for (const n of numbers) {
        const node = repository[`pr${n}`];
        if (node) nodes.set(n, node);
      }
      return nodes;
    } catch {
      return null;
    }
  }

  /** Stores the fresh identity fields a GraphQL node carries. */
  private upsertFromNode(prNumber: number, node: GqlPrNode): void {
    this.store.upsertPr({
      number: prNumber,
      branch: node.headRefName,
      baseRef: node.baseRefName,
      title: node.title,
      body: node.body,
      isDraft: node.isDraft,
      reviewDecision: (node.reviewDecision ?? "").toLowerCase(),
      state: node.state.toLowerCase(),
      mergedAt: node.mergedAt ?? undefined,
    });
  }

  /** Merge-close step: delegates to closeMergedPrs and formats notifications. */
  private async checkMerges(): Promise<string[]> {
    const results = await closeMergedPrs(this.store, this.gh);
    return results
      .filter((r) => r.newly || r.closedIssues.length > 0)
      .map((r) =>
        r.closedIssues.length > 0
          ? `PR #${r.prNumber} merged; closed ${r.closedIssues.map((n) => `#${n}`).join(", ")}`
          : `PR #${r.prNumber} merged`,
      );
  }

  /** Fills in title and body for tracked PRs that lack them. Retries next poll on failure. */
  private async refreshMeta(prNumber: number): Promise<void> {
    const pr = this.store.getPr(prNumber);
    if (!pr || (pr.title !== null && pr.body !== null)) return;
    const raw = await this.gh(["pr", "view", String(prNumber), "--json", "title,body"]);
    if (!raw) return;
    try {
      const meta = JSON.parse(raw) as { title?: string; body?: string };
      this.store.upsertPr({ number: prNumber, title: meta.title, body: meta.body });
    } catch {
      // malformed gh output; try again next poll
    }
  }

  private async checkCi(repo: string, prNumber: number): Promise<WatchEvent[]> {
    const raw = await this.gh(["pr", "checks", String(prNumber), "--json", "name,state,link"]);
    if (raw === null) return [];
    let checks: GhCheck[] = [];
    try {
      checks = JSON.parse(raw) as GhCheck[];
    } catch {
      return [];
    }
    return this.ciEventsFromChecks(repo, prNumber, checks);
  }

  /** CI transition detection over checks from either the REST or GraphQL path. */
  private async ciEventsFromChecks(repo: string, prNumber: number, checks: GhCheck[]): Promise<WatchEvent[]> {
    const prEntity = entityId("pr", prNumber);
    const failing = checks.filter((c) => CHECK_FAILURE.has(c.state));
    const pending = checks.some((c) => !["SUCCESS", "SKIPPED", "NEUTRAL", ...CHECK_FAILURE].includes(c.state));
    const lastRed = this.store.latestEvent("pr", prEntity, "ci_red");
    const lastGreen = this.store.latestEvent("pr", prEntity, "ci_green");
    const redOpen = lastRed && (!lastGreen || lastRed.ts > lastGreen.ts);

    if (failing.length > 0) {
      // One notification per red episode. Recovery (ci_green) closes the
      // episode; a failure after green notifies again.
      if (redOpen) return [];
      const runId = runIdFromLink(failing[0].link);
      const log = runId ? await this.gh(["run", "view", runId, "--log-failed"]) : null;
      const logExcerpt = log ? cap(log, LOG_CAP) : "(no log available)";
      this.store.appendEvent({
        entityKind: "pr",
        entityId: prEntity,
        kind: "ci_red",
        actor: "watcher",
        payload: {
          checks: failing.map((c) => c.name),
          logExcerpt,
        },
      });
      return [
        {
          kind: "ci_red",
          prNumber,
          level: "action",
          message:
            `FACTORY ci_red: PR #${prNumber} (${repo}) failing checks: ${failing.map((c) => c.name).join(", ")}.\n` +
            `Failing log excerpt:\n${logExcerpt}\n` +
            `Investigate, fix on the PR branch, and log with factory_log.`,
        },
      ];
    }

    if (checks.length > 0 && !pending && redOpen) {
      this.store.appendEvent({
        entityKind: "pr",
        entityId: prEntity,
        kind: "ci_green",
        actor: "watcher",
        payload: { checks: checks.map((c) => c.name) },
      });
      return [{ kind: "ci_green", prNumber, message: null, level: "info" }];
    }
    return [];
  }

  /**
   * Login of the token the factory posts under. Its own replies come back as
   * reviews and comments, and re-notifying on them is a loop. Resolved once;
   * an empty string means "unknown", which filters nothing.
   */
  private selfLogin: string | null = null;

  private async resolveSelfLogin(): Promise<string> {
    if (this.selfLogin === null) this.selfLogin = (await this.gh(["api", "user", "-q", ".login"]))?.trim() ?? "";
    return this.selfLogin;
  }

  private async checkReviews(repo: string, prNumber: number): Promise<WatchEvent[]> {
    await this.resolveSelfLogin();
    const raw = await this.gh(["pr", "view", String(prNumber), "--json", "reviews,comments"]);
    if (!raw) return [];
    let parsed: { reviews?: GhReview[]; comments?: GhComment[] };
    try {
      parsed = JSON.parse(raw);
    } catch {
      return [];
    }
    return this.reviewEventsFromData(repo, prNumber, parsed.reviews ?? [], parsed.comments ?? []);
  }

  /** Review and comment transition detection over data from either path. */
  private reviewEventsFromData(repo: string, prNumber: number, reviews: GhReview[], comments: GhComment[]): WatchEvent[] {
    const prEntity = entityId("pr", prNumber);
    const events: WatchEvent[] = [];

    // Every review is a first-class transition. Bots keep the bot_review
    // kind; human reviews land as human_review, including COMMENTED reviews.
    for (const review of reviews) {
      const login = review.author?.login ?? "";
      if (login && login === this.selfLogin) continue;
      const dedupe = `review:${login}:${review.submittedAt ?? ""}`;
      const body = cap(review.body ?? "", BODY_CAP);
      if (isBotLogin(login)) {
        if (this.store.hasEvent("pr", prEntity, "bot_review", dedupe)) continue;
        this.store.appendEvent({
          entityKind: "pr",
          entityId: prEntity,
          kind: "bot_review",
          actor: login,
          payload: { dedupe, verdict: review.state ?? "", body },
        });
        events.push({
          kind: "bot_review",
          prNumber,
          level: reviewLevel(review.state ?? ""),
          message:
            `FACTORY bot_review: ${login} on PR #${prNumber} (${repo}) verdict ${review.state ?? "?"}.\n` +
            `Body excerpt:\n${body}\n` +
            `Address the findings, then factory_note the PR with action=addressed.`,
        });
      } else {
        if (this.store.hasEvent("pr", prEntity, "human_review", dedupe)) continue;
        this.store.appendEvent({
          entityKind: "pr",
          entityId: prEntity,
          kind: "human_review",
          actor: login,
          payload: { dedupe, verdict: review.state ?? "", body, reviewer: login },
        });
        events.push({
          kind: "human_review",
          prNumber,
          level: reviewLevel(review.state ?? ""),
          message:
            `FACTORY human_review: ${login} on PR #${prNumber} verdict ${review.state ?? "?"}.\n` +
            `Body excerpt:\n${body}\n` +
            `Address the findings, then factory_note the PR with action=addressed.`,
        });
      }
    }

    const botComments = comments.filter((c) => isBotLogin(c.author?.login ?? ""));
    const latest = botComments.sort((a, b) => (a.createdAt ?? "").localeCompare(b.createdAt ?? "")).at(-1);
    if (latest) {
      const dedupe = `comment:${latest.author?.login}:${latest.createdAt ?? ""}`;
      const last = this.store.latestEvent("pr", prEntity, "bot_review");
      const alreadyNotified =
        this.store.hasEvent("pr", prEntity, "bot_review", dedupe) ||
        (last?.payload?.includes('"comment:') ?? false);
      if (!alreadyNotified) {
        const body = cap(latest.body ?? "", BODY_CAP);
        this.store.appendEvent({
          entityKind: "pr",
          entityId: prEntity,
          kind: "bot_review",
          actor: latest.author?.login,
          payload: { dedupe, verdict: "COMMENTED", body },
        });
        events.push({
          kind: "bot_review",
          prNumber,
          level: "action",
          message:
            `FACTORY bot_review: ${latest.author?.login} commented on PR #${prNumber} (${repo}).\n` +
            `Body excerpt:\n${body}\n` +
            `Address the findings, then factory_note the PR with action=addressed.`,
        });
      }
    }

    // Human PR comments land as human_review with verdict 'comment', under
    // the same dedupe discipline as bot comments.
    const humanComments = comments.filter((c) => {
      const author = c.author?.login ?? "";
      return !isBotLogin(author) && author !== this.selfLogin;
    });
    const latestHuman = humanComments.sort((a, b) => (a.createdAt ?? "").localeCompare(b.createdAt ?? "")).at(-1);
    if (latestHuman) {
      const login = latestHuman.author?.login ?? "";
      const dedupe = `comment:${login}:${latestHuman.createdAt ?? ""}`;
      const last = this.store.latestEvent("pr", prEntity, "human_review");
      const alreadyNotified =
        this.store.hasEvent("pr", prEntity, "human_review", dedupe) ||
        (last?.payload?.includes('"comment:') ?? false);
      if (!alreadyNotified) {
        const body = cap(latestHuman.body ?? "", BODY_CAP);
        this.store.appendEvent({
          entityKind: "pr",
          entityId: prEntity,
          kind: "human_review",
          actor: login,
          payload: { dedupe, verdict: "comment", body, reviewer: login },
        });
        events.push({
          kind: "human_review",
          prNumber,
          level: "action",
          message:
            `FACTORY human_review: ${login} on PR #${prNumber} verdict comment.\n` +
            `Body excerpt:\n${body}\n` +
            `Address the findings, then factory_note the PR with action=addressed.`,
        });
      }
    }

    return events;
  }
}

export interface MergeCloseResult {
  prNumber: number;
  closedIssues: number[];
  /** True when this call landed the pr's merged state_changed event. */
  newly: boolean;
}

/**
 * Merge-close core, shared by the watcher poll and /factory sweep. For every
 * tracked PR whose stored state is merged, lands one state_changed event and
 * closes every linked issue that is not already closed. Closes are
 * event-driven: one gh call per merge, retried next call on failure.
 * Idempotent: a recorded merge and a recorded close never repeat.
 */
export async function closeMergedPrs(store: Store, gh: GhRunner): Promise<MergeCloseResult[]> {
  const results: MergeCloseResult[] = [];
  for (const pr of store.listPrs()) {
    if (pr.state !== "merged") continue;
    const prEntity = entityId("pr", pr.number);
    const recorded = store.db
      .prepare(
        `SELECT 1 FROM events
         WHERE entity_kind = 'pr' AND entity_id = ? AND kind = 'state_changed'
           AND json_extract(payload, '$.status') = 'merged' LIMIT 1`,
      )
      .get(prEntity);
    const newly = recorded === undefined;
    if (newly) {
      store.appendEvent({
        entityKind: "pr",
        entityId: prEntity,
        kind: "state_changed",
        actor: "watcher",
        payload: { status: "merged", mergedAt: pr.merged_at },
      });
    }
    const closedIssues: number[] = [];
    if (pr.issue_number !== null) {
      const issueEntity = entityId("issue", pr.issue_number);
      const last = store.db
        .prepare(
          `SELECT json_extract(payload, '$.status') AS status FROM events
           WHERE entity_kind = 'issue' AND entity_id = ? AND kind = 'state_changed'
           ORDER BY ts DESC, id DESC LIMIT 1`,
        )
        .get(issueEntity) as { status: string | null } | undefined;
      if (last?.status !== "closed") {
        const out = await gh(["issue", "close", String(pr.issue_number), "--comment", `Fixed by #${pr.number}.`]);
        if (out !== null) {
          store.appendEvent({
            entityKind: "issue",
            entityId: issueEntity,
            kind: "state_changed",
            actor: "watcher",
            payload: { status: "closed", pr: pr.number },
          });
          closedIssues.push(pr.issue_number);
        }
      }
    }
    results.push({ prNumber: pr.number, closedIssues, newly });
  }
  return results;
}
