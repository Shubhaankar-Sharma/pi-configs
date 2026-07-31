import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

interface GitInfo {
  repoName: string | null;
  repoRoot: string | null;
  branch: string | null;
  isDirty: boolean;
}

function execGit(cwd: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile("git", args, { cwd, timeout: 1000 }, (err, stdout) => {
      resolve(err ? null : stdout.trim());
    });
  });
}

async function readGitInfo(cwd: string): Promise<GitInfo> {
  const root = await execGit(cwd, ["rev-parse", "--show-toplevel"]);
  if (!root) return EMPTY_GIT_INFO;

  const branch = await execGit(cwd, ["branch", "--show-current"]);
  const dirty = await new Promise<boolean>((resolve) => {
    execFile(
      "git",
      ["--no-optional-locks", "diff-index", "--quiet", "HEAD", "--"],
      { cwd, timeout: 1000 },
      (err) => resolve((err as { code?: number } | null)?.code === 1),
    );
  });

  return {
    repoName: path.basename(root),
    repoRoot: root,
    branch: branch || null,
    isDirty: dirty,
  };
}

function fmt(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return `${n}`;
}

function nowHMS(): string {
  return new Date().toTimeString().slice(0, 8);
}

interface TodayStats {
  cost: number;
  tokens: number;
  cacheRead: number;
}

// Dollar cost and cache stats of all assistant messages today, across
// every session. pi writes usage.cost per message. Cached for TODAY_TTL.
function readTodayStats(): TodayStats {
  const today = new Date().toISOString().slice(0, 10);
  const sessionsDir = path.join(os.homedir(), ".pi", "agent", "sessions");
  const stats: TodayStats = { cost: 0, tokens: 0, cacheRead: 0 };

  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.name.endsWith(".jsonl")) {
        // Top-level sessions start with the date. Subagent sessions are
        // nested (…/<session-id>/<child-id>/run-0/session.jsonl) and do
        // not. Use mtime as a cheap pre-filter, entry timestamps decide.
        const dated = entry.name.startsWith(today);
        if (!dated) {
          try {
            const st = fs.statSync(full);
            if (st.mtime.toISOString().slice(0, 10) !== today) continue;
          } catch {
            continue;
          }
        }
        try {
          for (const line of fs.readFileSync(full, "utf-8").split("\n")) {
            if (!line.includes('"cost"')) continue;
            try {
              const parsed = JSON.parse(line);
              const stamp =
                typeof parsed.timestamp === "string" ? parsed.timestamp.slice(0, 10) : "";
              if (
                parsed.type === "message" &&
                parsed.message?.role === "assistant" &&
                stamp === today &&
                typeof parsed.message?.usage?.cost?.total === "number"
              ) {
                stats.cost += parsed.message.usage.cost.total;
                stats.tokens += parsed.message.usage.totalTokens ?? 0;
                stats.cacheRead += parsed.message.usage.cacheRead ?? 0;
              }
            } catch {}
          }
        } catch {}
      }
    }
  };

  walk(sessionsDir);
  return stats;
}

// Number of pack runs today, from the pack history log.
function readTodayPackRuns(): number {
  const today = new Date().toISOString().slice(0, 10);
  const historyPath = path.join(os.homedir(), ".pi", "agent", "pack-history.jsonl");
  try {
    return fs
      .readFileSync(historyPath, "utf-8")
      .split("\n")
      .filter((line) => line.includes(`"ts":"${today}`)).length;
  } catch {
    return 0;
  }
}

const EMPTY_GIT_INFO: GitInfo = { repoName: null, repoRoot: null, branch: null, isDirty: false };

export default function (pi: ExtensionAPI) {
  pi.on("session_start", (_event, ctx) => {
    let gitInfo: GitInfo = EMPTY_GIT_INFO;
    let gitCacheAt = 0;
    const GIT_TTL = 3000;

    let todayStats: TodayStats = { cost: 0, tokens: 0, cacheRead: 0 };
    let todayPackRuns = 0;
    let todayCacheAt = 0;
    const TODAY_TTL = 60_000;

    function refreshTodayStats(): void {
      const now = Date.now();
      if (now - todayCacheAt <= TODAY_TTL) return;
      todayCacheAt = now;
      todayStats = readTodayStats();
      todayPackRuns = readTodayPackRuns();
    }

    function resetGitInfo(): void {
      gitCacheAt = 0;
      gitInfo = EMPTY_GIT_INFO;
    }

    ctx.ui.setFooter((tui, theme, footerData) => {
      const clockTimer = setInterval(() => tui.requestRender(), 60_000);

      function refreshGitInfo(): void {
        const now = Date.now();
        if (now - gitCacheAt <= GIT_TTL) return;

        gitCacheAt = now;
        const cwd = process.cwd();
        readGitInfo(cwd).then((info) => {
          if (cwd !== process.cwd()) {
            gitCacheAt = 0;
            return;
          }

          gitInfo = info;
          tui.requestRender();
        });
      }

      const unsubCwd = pi.events.on("local:cwd_changed", () => {
        resetGitInfo();
        tui.requestRender();
      });

      return {
        dispose: () => {
          clearInterval(clockTimer);
          unsubCwd();
        },
        invalidate() {},
        render(width: number): string[] {
          refreshGitInfo();
          refreshTodayStats();
          let input = 0,
            output = 0,
            sessionCost = 0,
            contextTokens = 0;
          let thinking = "";
          const entries = ctx.sessionManager.getBranch();
          for (let i = entries.length - 1; i >= 0; i--) {
            const entry = entries[i];
            if (entry.type === "message" && entry.message.role === "assistant") {
              const m = entry.message as AssistantMessage;
              input += m.usage.input;
              output += m.usage.output;
              sessionCost += (m.usage as { cost?: { total?: number } }).cost?.total ?? 0;
              if (contextTokens === 0) {
                // Last assistant message: prompt tokens = current context size.
                const cacheRead = (m.usage as { cacheRead?: number }).cacheRead ?? 0;
                contextTokens = m.usage.input + cacheRead;
              }
            } else if (entry.type === "thinking_level_change" && !thinking) {
              thinking = entry.thinkingLevel;
            }
          }
          const contextWindow = (ctx.model as { contextWindow?: number } | undefined)?.contextWindow ?? 0;
          const contextPct = contextWindow > 0 ? Math.round((contextTokens / contextWindow) * 100) : 0;

          const { repoName, repoRoot, branch, isDirty } = gitInfo;
          const modelId = ctx.model?.id.split("/").at(-1) ?? "no model";
          const cwd = process.cwd();
          const repoRelativePath = repoRoot ? path.relative(repoRoot, cwd) : "";
          const cwdLabel = repoName
            ? repoRelativePath
              ? path.join(repoName, repoRelativePath)
              : repoName
            : path.basename(cwd);

          const dirPart = repoName ? theme.fg("accent", cwdLabel) : theme.fg("dim", cwdLabel);

          const branchPart = branch ? "  " + theme.fg("success", branch) : "";
          const dirtyPart = isDirty ? " " + theme.fg("warning", "*") : "";
          const timePart = "  " + theme.fg("dim", nowHMS().slice(0, 5));

          // Pack indicator: 📦 + size when a pack was built in this repo.
          // Shows the system is being used. Cached with the git TTL.
          let packPart = "";
          if (repoRoot) {
            try {
              const st = fs.statSync(path.join(repoRoot, ".pi", "pack.xml"));
              const ageMin = Math.round((Date.now() - st.mtimeMs) / 60_000);
              const estTok = Math.round((st.size * 10) / 35);
              packPart =
                "  " +
                theme.fg("accent", `📦${fmt(estTok)}`) +
                theme.fg("dim", ageMin < 1 ? " now" : ` ${ageMin}m`) +
                (todayPackRuns > 0 ? theme.fg("dim", ` ×${todayPackRuns}`) : "");
            } catch {}
          }
          const cacheHitPct =
            todayStats.tokens > 0 ? Math.round((todayStats.cacheRead / todayStats.tokens) * 100) : 0;

          const statuses = footerData.getExtensionStatuses();
          const statusPart =
            statuses.size > 0
              ? "  " + [...statuses.values()].map((s) => theme.fg("accent", s)).join("  ")
              : "";

          const left = dirPart + branchPart + dirtyPart + packPart + timePart + statusPart;

          const ctxColor = contextPct >= 80 ? "error" : contextPct >= 60 ? "warning" : "success";
          const ctxPart =
            contextWindow > 0
              ? theme.fg(ctxColor, ` ctx${contextPct}%`)
              : "";

          const right =
            theme.fg("accent", modelId) +
            (thinking ? theme.fg("dim", ` ${thinking}`) : "") +
            ctxPart +
            theme.fg("success", `  ↑${fmt(input)}`) +
            theme.fg("warning", ` ↓${fmt(output)}`) +
            theme.fg("dim", " ") +
            theme.fg("accent", `$${sessionCost.toFixed(2)}`) +
            theme.fg("dim", "  today ") +
            theme.fg("accent", `$${todayStats.cost.toFixed(2)}`) +
            theme.fg("dim", " cache ") +
            theme.fg(cacheHitPct >= 80 ? "success" : cacheHitPct >= 50 ? "warning" : "error", `${cacheHitPct}%`);

          const gap = Math.max(1, width - visibleWidth(left) - visibleWidth(right));
          return [truncateToWidth(left + " ".repeat(gap) + right, width)];
        },
      };
    });
  });
}
