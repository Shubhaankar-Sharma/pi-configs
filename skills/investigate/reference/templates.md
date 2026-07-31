# Investigation Templates

## Directory Structure

Create this under `./tmp/`:

```
tmp/investigation/
├── plan.md
├── threads/
│   └── T01-<short-name>/
│       ├── question.md
│       ├── experiment-001.md
│       ├── learning-001.md
│       └── status.md
└── merge/
    └── merge-001.md
```

---

## plan.md — the central theory

This document represents your current best understanding of the system and the task. Everything you learn must eventually flow back here.

Required fields:

```
goal: <what you're trying to accomplish>
confidence: <0.0–1.0>
assumptions:
  - <things you believe but haven't verified>
unknowns:
  - <things that block progress>
current_strategy: <how you plan to proceed>
```

Update `plan.md` every time a thread closes. It must always reflect the latest understanding — stale plans cause bad decisions downstream.

---

## question.md

```
Question:
<a single, specific, answerable question>

Why this matters:
<how the answer affects the plan>

Expected outcome:
<what you think you'll find — this is your first hypothesis>
```

The question must be answerable through investigation. "Why is this broken?" is not a question — "Does the lock get released before or after the callback?" is.

---

## experiment-NNN.md

```
Hypothesis:
<what you believe is true, and why>

Steps:
1. <concrete action>
2. <concrete action>
3. <instrument code / add logging if needed>

Observations:
<what actually happened>

Result: Supported / Falsified / Inconclusive
```

---

## learning-NNN.md

```
What we now know:
<the conclusion, stated as a belief>

Evidence:
  - <file:line or observation>
  - <file:line or observation>

Remaining unknowns:
  - <what's still unclear>

Implications for the plan:
<what needs to change in plan.md>
```

Be specific about evidence. "I think X" without a pointer to where you saw it is not a learning.

---

## merge/merge-NNN.md

```
Threads merged: <T0N-name>

Previous belief:
<what plan.md said before>

New belief:
<what you now know>

Plan updates:
  - <specific change>
  - <specific change>
```

The merge document is a permanent record of how understanding evolved — it's what lets a new agent session pick up without losing context.

---

## status.md

One of:
- `OPEN` — actively being investigated
- `BLOCKED` — experiment budget exhausted, question unresolved
- `DONE` — question answered, learning written
- `ABANDONED` — question turned out not to matter
