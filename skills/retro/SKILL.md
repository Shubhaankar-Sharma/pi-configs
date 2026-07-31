---
name: retro
description: Run a structured retrospective after a PR merges. Reads the issue thread, extracts concrete learnings, posts them, and updates skills or agent rules when the system failed. Use when the user says /retro or after a merge.
user-invocable: true
arg-description: "Issue number (required). Example: /retro 123"
---

# Retro

Extract specific, actionable findings from a finished PR cycle. No
generic "things went well" filler. Every finding points to a concrete
moment in the issue thread or the codebase. Every suggestion is specific
enough to apply directly.

## Steps

1. Read the full issue thread: `gh issue view <n> --comments`.
2. Read the linked PR: `gh pr view <pr> --comments` and the diff summary.
3. Answer these questions. Skip any with no evidence.
   - Where did an agent produce wrong work? What input was missing?
   - Where did a review miss something CI or a human caught later?
   - Where did the workflow stall waiting on the human? Was the stall
     justified?
   - Which oracle or verifier caught a real bug? Which gate fired and
     was noise?
   - What did the human override? Was the agent's original position
     actually right?
4. Post one comment to the issue with the findings. Structure:
   - **Findings**: what happened, with evidence links.
   - **System fixes**: changes to skills, agent prompts, or rules that
     would prevent the failure. Each names the exact file to change.
   - **Keep doing**: practices that earned their cost.
5. If a system fix names a skill or agent file, apply it now. Small
   edits only. Report what changed.

## Rules

- Blame the system, not the model. A wrong worker output is a brief
  problem, a missing oracle, or a missing claim.
- If there is nothing to learn, say that and post nothing.
