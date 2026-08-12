// planning.ts — prompt builders for the factory's planning stage.
// The orchestrator drives the plan-review loop through the normal subagent
// path and records state via factory_plan. This module owns only the prompts.

export interface PlanIssue {
  number: number;
  title: string;
  body: string;
}

/**
 * Builds the architect brief for one issue. The architect must produce a
 * skeleton (files + exported signatures, no bodies), falsifiable claims about
 * the bug and the fix, and oracles (tests that prove each claim). The plan is
 * reviewed before any implementation starts, so claims must be checkable.
 */
export function buildPlanPrompt(issue: PlanIssue): string {
  return [
    `Task: FACTORY PLAN — issue #${issue.number}: ${issue.title}`,
    "You are the architect on a bug-fix factory planning stage. You do NOT write the fix. You write the plan another worker will execute.",
    "",
    "ISSUE:",
    issue.body.trim(),
    "",
    "Produce a plan with exactly these sections:",
    "",
    "1. ROOT CAUSE HYPOTHESIS. The mechanism, not the symptom. Name the file and function. If you are not sure, say what evidence would settle it.",
    "2. SKELETON. The files you will touch and the exported signatures you will add or change. Signatures only, no bodies. Doc comments on each: intent, preconditions, invariants.",
    "3. FALSIFIABLE CLAIMS. A numbered list. Each claim is one sentence that can be proven false, e.g. \"buildPoolConfig never sets search_path on the admin pool connection\". No vague claims.",
    "4. ORACLES. For each claim, the test or command that decides it. An oracle is runnable and has a clear pass/fail. The first oracle must reproduce the bug and fail before the fix.",
    "5. FIX SHAPE. One paragraph. The smallest correct change, and why smaller or larger alternatives lose.",
    "6. RISKS. What the fix could break, and the oracle that catches each risk.",
    "",
    "RULES:",
    "- Read the code before writing the plan. Cite file:line for every claim about current behavior.",
    "- Do not implement. No code bodies, no commits, no branches.",
    "- The plan is approved only when every claim has an oracle. Write it so a reviewer can check that mechanically.",
  ].join("\n");
}
