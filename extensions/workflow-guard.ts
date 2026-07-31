import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// workflow-guard.ts — deterministic nudges so the agent uses the system.
// Matches the user's prompt before the turn starts and appends the rules
// to the system prompt for that turn only. Not stored in session history.
// No model judgment involved.

const RULES: Array<{ pattern: RegExp; inject: string }> = [
  {
    pattern: /\breview\b|\bpyramid/i,
    inject:
      "WORKFLOW RULE (workflow-guard): Before any review, run `~/.pi/agent/bin/pack` first. " +
      "Give reviewers the pack path. Never review from your own context alone. " +
      "Scale the harness to the diff: small = one reviewer + one verifier, medium = reviewer + second opinion, large = full pyramid.",
  },
  {
    pattern: /\bimplement\b|\bbuild\b|\badd\b.*\b(feature|endpoint|command)\b/i,
    inject:
      "WORKFLOW RULE (workflow-guard): Implementation uses neki-worker agents, not inline edits. " +
      "Pin models, paste excerpts not pointers, steer the same child for fix loops. " +
      "When done, run deslop on the diff before any review.",
  },
  {
    pattern: /\bdesign\b|\barchitect\b|\bshape\b/i,
    inject:
      "WORKFLOW RULE (workflow-guard): Design goes through neki-architect (opus-5). " +
      "Output is skeleton + DAG + claims + oracles. Human approves before implementation.",
  },
];

export default function (pi: ExtensionAPI) {
  pi.on("before_agent_start", async (event) => {
    const prompt: string = (event as { prompt?: string }).prompt ?? "";
    const hits = RULES.filter((r) => r.pattern.test(prompt));
    if (hits.length === 0) return;

    const extra = hits.map((h) => h.inject).join("\n\n");
    return {
      systemPrompt: `${(event as { systemPrompt?: string }).systemPrompt ?? ""}\n\n${extra}`,
    };
  });
}
