---
name: investigate
description: Hypothesis-driven investigation for when you're stuck. Use when a bug has multiple causes, implementation keeps failing, or you're making random changes hoping something works.
---

# Investigate

Treat complex engineering problems the way a scientist treats an experiment: form a hypothesis, test it, record what you learn, update your model, repeat. Never modify code without a reason grounded in evidence.

This workflow prevents thrashing — making random changes, undoing them, trying variations, losing track of what was learned.

## When to use

- You don't fully understand the system you're modifying
- Implementation has stalled or failed more than once
- Multiple explanations for the observed behavior are possible
- The plan has significant unknowns

Skip it for simple, well-understood tasks.

---

## Workflow

All artifacts go in `./tmp/investigation/`. See [templates](./reference/templates.md) for file formats and directory structure.

### 1. Find the existing plan

Before creating anything, look for a plan that's already in progress — check the tracking issue, the conversation history, or ask the user.

**If a plan exists** — use it. Add `confidence` (0.0-1.0), `assumptions`, and `unknowns` fields to it. Investigation threads will resolve those unknowns and raise the confidence until you can proceed. Do not create a separate plan.

**If no plan exists** (e.g., you hit a surprise during implementation) — create `./tmp/investigation/plan.md` for this specific problem.

Either way, the plan is your central theory. Keep it up to date as you learn.

### 2. Open threads for blocking questions

One thread = one question. Name them sequentially: `T01-parameter-numbering`, `T02-lock-ordering`.

Each thread gets a `question.md` with a specific, answerable question and your initial hypothesis.

### 3. Run experiments

Each experiment tests one hypothesis. Write it before you run it. Record what actually happened.

**Hard limit: 3 experiments per thread.** If you haven't resolved the question after 3, the thread is BLOCKED — close it, update the plan, and reconsider your approach. You're probably asking the wrong question.

Never modify code without a hypothesis.

### 4. Write learnings

After experiments, synthesize what you now know. Be specific about evidence — "I think X" without a file:line pointer is not a learning.

### 5. Merge knowledge back to the plan

When a thread closes as DONE, write a merge document (previous belief → new belief → plan updates), then update the plan — whichever plan you're working against.

---

## Moving on

Only exit investigation when:
- Confidence is >= 0.7
- Critical unknowns are resolved
- Strategy is stable

If you came from planning, this means the plan is ready for implementation. If you came from implementation, this means you understand the problem and can fix it.

During implementation: if you stall twice on the same problem, stop and open a new investigation thread.

---

## Handing off to a new session

If investigation stalls or context is filling up: ensure `plan.md` is current, all threads have status, then hand off the `investigation/` directory. The new session can continue without re-deriving what was learned.

If a branch/decision in the investigation can be probed locally, run the probe, record the result, and commit to one path. Only hand off a fork (e.g. "confirm X accepts this, or else do Y") when the decision genuinely requires a human — in that case label it `blocked-on-human-decision` rather than shipping an unresolved fork downstream. Handing off a fork makes a downstream agent guess, and a wrong guess costs a full extra round.

---

## Stop conditions

Stop when the goal you started with is resolved. Investigation can start during planning or during implementation — the stop condition depends on where you came from:

1. **Started during planning**: unknowns resolved, plan can proceed with confidence >= 0.7
2. **Started during implementation**: bug understood and fixed, or blocker resolved and tests pass
3. Experiment budget exceeded across threads — step back and reconsider the approach
4. Investigation reveals current approach is invalid — choose a new strategy

---

## Anti-patterns

- **Random modifications** — every code change needs a hypothesis
- **Repeating the same experiment** — understand why it failed before retrying
- **Ignoring falsified hypotheses** — a falsified result is information; update your model
- **Implementing inside a thread** — threads are for understanding, not shipping
- **Letting plan.md go stale** — if the plan doesn't reflect what you know, it will mislead you
