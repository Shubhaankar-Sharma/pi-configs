import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { execFile } from "node:child_process";

// monitor.ts — watches the current branch. Zero tokens while idle.
// On CI failure or new PR review comments, injects a user message into the
// session via pi.sendUserMessage. The agent picks it up and acts.

const POLL_MS = 60_000;
const LOG_TAIL_LINES = 60;
const MAX_COMMENT_CHARS = 400;

function exec(cmd: string, args: string[], cwd: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(cmd, args, { cwd, timeout: 20_000 }, (err, stdout) => {
      resolve(err ? null : stdout.trim());
    });
  });
}

interface GhRun {
  databaseId: number;
  name: string;
  status: string;
  conclusion: string;
  headSha: string;
}

export default function (pi: ExtensionAPI) {
  let timer: ReturnType<typeof setInterval> | null = null;
  let enabled = true;
  // Runs already reported, per commit sha. Never report the same run twice.
  const reportedRuns = new Set<number>();
  // Highest PR comment id seen. Only newer comments get injected.
  let lastCommentId = 0;
  let busy = false;

  async function currentBranch(cwd: string): Promise<string | null> {
    return await exec("git", ["branch", "--show-current"], cwd);
  }

  async function checkCI(cwd: string, branch: string): Promise<string | null> {
    const raw = await exec(
      "gh",
      ["run", "list", "--branch", branch, "--limit", "10",
       "--json", "databaseId,name,status,conclusion,headSha"],
      cwd,
    );
    if (!raw) return null;

    let runs: GhRun[];
    try {
      runs = JSON.parse(raw);
    } catch {
      return null;
    }

    for (const run of runs) {
      if (run.conclusion !== "failure") continue;
      if (reportedRuns.has(run.databaseId)) continue;
      reportedRuns.add(run.databaseId);

      const log = await exec("gh", ["run", "view", String(run.databaseId), "--log-failed"], cwd);
      const tail = log ? log.split("\n").slice(-LOG_TAIL_LINES).join("\n") : "(no log available)";
      return (
        `CI failed on branch ${branch}. Workflow: ${run.name}.\n` +
        `Failing log tail:\n${tail}\n` +
        `Investigate the failure and fix it.`
      );
    }
    return null;
  }

  async function checkReviewComments(cwd: string, branch: string): Promise<string | null> {
    const prRaw = await exec("gh", ["pr", "view", "--json", "number,url"], cwd);
    if (!prRaw) return null;

    let pr: { number: number; url: string };
    try {
      pr = JSON.parse(prRaw);
    } catch {
      return null;
    }
    if (!pr.number) return null;

    const repoRaw = await exec("gh", ["repo", "view", "--json", "nameWithOwner"], cwd);
    if (!repoRaw) return null;
    const repo = JSON.parse(repoRaw).nameWithOwner;

    const commentsRaw = await exec(
      "gh",
      ["api", `repos/${repo}/pulls/${pr.number}/comments`, "--paginate"],
      cwd,
    );
    if (!commentsRaw) return null;

    let comments: Array<{ id: number; path: string; line?: number; body: string; user: { login: string } }>;
    try {
      comments = JSON.parse(commentsRaw);
    } catch {
      return null;
    }

    const fresh = comments.filter((c) => c.id > lastCommentId).sort((a, b) => a.id - b.id);
    if (fresh.length === 0) return null;

    if (lastCommentId === 0) {
      // First poll in this session. Set the baseline, do not replay history.
      lastCommentId = fresh[fresh.length - 1].id;
      return null;
    }
    lastCommentId = fresh[fresh.length - 1].id;

    const items = fresh
      .slice(-5)
      .map((c) => {
        const body = c.body.length > MAX_COMMENT_CHARS ? c.body.slice(0, MAX_COMMENT_CHARS) + "…" : c.body;
        return `- ${c.user.login} on ${c.path}${c.line ? `:${c.line}` : ""}: ${body}`;
      })
      .join("\n");

    return (
      `PR #${pr.number} has ${fresh.length} new review comment${fresh.length === 1 ? "" : "s"}.\n` +
      `${items}\n` +
      `Read them and address each one.`
    );
  }

  async function poll(ctx: { hasUI: boolean }): Promise<void> {
    if (!enabled || busy) return;
    busy = true;
    try {
      const cwd = process.cwd();
      const branch = await currentBranch(cwd);
      if (!branch || branch === "main" || branch === "master") return;

      const ciMessage = await checkCI(cwd, branch);
      if (ciMessage) {
        pi.sendUserMessage(ciMessage, { deliverAs: "followUp" });
        return; // One injection per poll. Review comments wait for next poll.
      }

      const reviewMessage = await checkReviewComments(cwd, branch);
      if (reviewMessage) {
        pi.sendUserMessage(reviewMessage, { deliverAs: "followUp" });
      }
    } finally {
      busy = false;
    }
  }

  pi.on("session_start", (_event, ctx) => {
    if (!ctx.hasUI) return;
    reportedRuns.clear();
    lastCommentId = 0;
    timer = setInterval(() => {
      poll(ctx).catch(() => {});
    }, POLL_MS);
  });

  pi.on("session_shutdown", () => {
    if (timer) clearInterval(timer);
    timer = null;
  });

  pi.registerCommand("monitor", {
    description: "Toggle CI and review-comment monitoring. Usage: /monitor on|off",
    handler: async (args, ctx) => {
      enabled = args?.trim() !== "off";
      ctx.ui.notify(`monitor ${enabled ? "on" : "off"}`, "info");
    },
  });
}
