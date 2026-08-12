import type { WorkerTask } from "./tasks.ts";

// prompt.ts — the factory's worker brief, parameterized.
// One builder serves both executors: the orchestrator pastes the same brief
// into a local subagent run, and CursorExecutor sends it to a cloud agent.
//
// Skill delivery differs per backend. Cloud agents on the Cursor runtime pick
// up .cursor/skills from the repo on their own. Local subagents read skills
// from ~/.pi/agent/skills. The names are inlined either way, so the
// instruction is explicit and does not depend on either mechanism.

const STRICT_RULES = [
  "1. REPRODUCE FIRST. Write a failing test that proves the bug on your base commit. Run it and watch it fail. No fix without this oracle. If the bug proves unreproducible on the base branch, STOP and report the evidence instead of fixing.",
  "2. ROOT CAUSE IN WRITING. Before writing the fix, write the mechanism (not the symptom) into factory-notes/<issue>.md at the repo root.",
  "3. BEST FIX, NOT A RUBBER PATCH. If the bug is a symptom of an architectural flaw inside the subsystem, refactor properly. SCOPE GUARD: subsystem-internal refactors are allowed. If the correct fix crosses subsystems, STOP: write the proposal into factory-notes/<issue>.md and report back without fixing.",
  "4. PROVE IT. Oracle test green. Package tests green. Build green. Paste exact commands and results in your report.",
  "5. STYLE. Match existing package patterns. Read before writing. Short names, early returns, minimal comments. Exported signatures get doc comments: intent, preconditions, invariants.",
  "6. GIT. Commit with `git commit --no-verify`. No Co-Authored-By. Work only on your assigned branch. Push and open a DRAFT PR. PR body: root cause, fix, oracle test, proof commands, \"Refs #<issue>\". Drafts only, never mark ready, never merge.",
  "7. REPORT. End with: issue number, root cause (2 sentences), fix summary, oracle proof (commands + before/after), package test results, PR link, residual risks, exact files changed.",
];

/**
 * Branch naming for new work: factory/<issue>-<slug> off the default branch.
 * Stacking is opt-in: a caller passes an explicit base branch only when two
 * issues are truly coupled.
 */
export function factoryBranch(issueNumber: number, slug: string): string {
  const clean = slug
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return `factory/${issueNumber}-${clean || "work"}`;
}

/**
 * Builds the full worker brief for one issue.
 * task carries identity and role; issueExcerpt is the issue body (or a scout
 * digest of it); sharedBrief is the shared context every worker sees.
 * The returned string is self-contained: the worker needs no other input.
 */
export function buildWorkerPrompt(task: WorkerTask, issueExcerpt: string, sharedBrief: string): string {
  const skills =
    task.skills.length > 0
      ? task.skills.map((s) => `- ${s}`).join("\n")
      : "- (none assigned)";

  return [
    `Task: FACTORY WORKER BRIEF — issue #${task.issueNumber}`,
    `Role: ${task.role}. You are one worker in a bug-fix factory. Fix exactly ONE issue, assigned below.`,
    "",
    "SHARED BRIEF (applies to every worker):",
    sharedBrief.trim(),
    "",
    "STRICT RULES:",
    ...STRICT_RULES,
    "",
    "Relevant skills:",
    skills,
    "Apply these skills where they fit the work. If a skill is not present in your environment, say so in the report.",
    "",
    `TASK: issue #${task.issueNumber}.`,
    `Branch: ${task.branch} is checked out and based off the default branch. Do not touch any other branch.`,
    "",
    "ISSUE:",
    issueExcerpt.trim(),
    "",
    "DO NOT: modify the default branch, push to it, touch other worktrees or branches, spawn subagents, merge PRs.",
  ].join("\n");
}
