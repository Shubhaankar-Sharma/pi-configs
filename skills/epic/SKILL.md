---
name: epic
description: "Create and evolve multi-PR tracking issues for large efforts. Structures work into goal, known facts, open questions, and a progressive work breakdown. Use when starting a new multi-PR effort or updating an existing one after work lands."
user-invocable: true
allowed-tools: Read, Bash, Grep, Glob
arg-description: "Mode and issue number. Examples: /epic create, /epic update 1866, /epic update 1866 'subquery routing landed'"
---

# Epic: Multi-PR Effort Tracking

Epics are work that spans multiple PRs over days or weeks. They need a different kind of tracking than individual PR cycles — less about handoff mechanics, more about what we know, what we don't, and what's next.

This skill manages a GitHub issue as a **living document** that evolves as understanding grows.

## Core principle: plan as needed

Don't detail everything upfront. Only the next 1-2 work items need enough detail to start. Everything else stays rough until it's promoted. The issue is a planning document that gets more detailed over time, not a spec that gets written once.

---

## Modes

### `/epic create` — Start a new epic

### `/epic update <issue>` — Update after work lands

Optional third argument: a short note about what happened (e.g., `'schema generator merged'`).

---

## Create Mode

### Step 1: Interview

Before writing anything, interview the human. You need to understand the shape of the work, not the implementation details.

**Questions to cover:**

1. **What's the goal?** What does "done" look like? How will we know this effort succeeded?
2. **What do we know today?** Existing code, prior art, constraints, decisions already made.
3. **What don't we know?** Unknowns, risks, things we need to figure out. **This question is mandatory — do not skip it.** Every epic has unknowns. If the human says "nothing", push back: "What's the thing you're least confident about?"
4. **What are the rough pieces of work?** Not a detailed plan — just the big chunks. Some will be clear, some will be vague. That's fine.
5. **What should we do first?** Which piece has the highest learning value or unblocks the most?

Adapt based on context. If you already know some answers from the conversation, don't re-ask.

### Step 2: Draft the issue

Build the issue body using the Epic Template below. Write it to `./tmp/epic-draft.md` for review.

### Step 3: Review with the human

Show the draft. Ask: "Does this capture it? Anything missing or wrong?" Iterate until they're satisfied.

### Step 4: Create the issue

```bash
gh issue create --title "<epic title>" --body-file ./tmp/epic-draft.md --label "epic"
```

If the `epic` label doesn't exist, create without it — don't fail on a missing label.

Record the new epic for the status line — capture the URL `gh issue create` prints and take the trailing number (best-effort; no-op without `tp-state`):

```bash
EPIC_URL=$(gh issue create --title "<epic title>" --body-file ./tmp/epic-draft.md --label "epic")
echo "$EPIC_URL"
tp-state set --epic "${EPIC_URL##*/}" 2>/dev/null || true
```

Clean up: `rm -f ./tmp/epic-draft.md`

Tell the user the issue URL and stop.

---

## Update Mode

### Step 1: Read the current state

```bash
gh issue view <number> --json body,title,comments
```

Parse the current issue body to understand: goal, what's known, open questions, work breakdown, decision log.

If the user provided a note, use it as context. Otherwise, ask: "What just happened? What did we learn?"

### Step 2: Interview for updates

Ask targeted questions based on what changed:

1. **What landed?** Which work items are done? Link the PR if there is one.
2. **What did we learn?** New knowledge, surprises, things that turned out different than expected. Add to "What We Know."
3. **Open questions resolved?** Did any unknowns become knowns?
4. **New questions?** Did the work reveal new unknowns? New risks?
5. **What's next?** Does the next item still make sense, or should we re-sequence?
6. **Any decisions made?** Choices between alternatives, tradeoffs accepted.

Skip questions with obvious answers. The goal is to capture the delta, not rehash everything.

### Step 3: Update the issue body

Edit the issue body in place — the issue body is the living document, not the comments.

```bash
gh issue edit <number> --body-file ./tmp/epic-update.md
```

**What changes:**
- Move completed items to Done (with PR link and one-line learning)
- Update "What We Know" with new knowledge
- Remove resolved open questions, add new ones
- Promote "Later" items to "Next" if they're ready
- Add decision log entries
- Detail the next work item if it was previously rough

### Step 4: Post an update comment

Post a short comment summarizing what changed — this creates a timeline that's easier to scan than diffing the issue body.

```markdown
## Update — <date>

**Completed:** <item> (#PR)
**Learned:** <one-line insight>
**Next:** <what's coming>
**Open questions changed:** <added/resolved/unchanged>
```

### Step 5: Clean up and stop

```bash
rm -f ./tmp/epic-update.md
```

Record this epic for the status line (best-effort; no-op without `tp-state`):

```bash
tp-state set --epic <number> 2>/dev/null || true
```

Tell the user the issue URL and stop.

---

## Epic Template

```markdown
## Goal

<What does "done" look like? 1-3 sentences. This is the success criterion.>

## What We Know

<Current understanding. Constraints, decisions already made, relevant existing code or patterns.
Updated as work progresses — this section grows over time.>

## Open Questions

<Explicit unknowns. Each one is something we need to figure out before we can confidently plan
the work that depends on it. Questions get resolved (moved to "What We Know") or spawn new
work items as the epic progresses.>

- [ ] <Question 1>
- [ ] <Question 2>

## Work Breakdown

Items are at different levels of readiness. Only "Next" items need enough detail to start work.
Everything else is intentionally rough.

### Done
<Empty at creation. Filled in as PRs land.>

### In Progress
<Empty at creation, or current active work.>

### Next
<1-2 items with enough detail to pick up. Each should have: what, why, rough approach, and
acceptance criteria. These are the items ready for /pickup.>

### Later
<Rough items. 1-2 sentences each. Will be detailed when promoted to Next.>

### Unknown
<Work we suspect exists but can't define yet. Often tied to open questions.
"Something around X, but we need to answer Q first.">

## Decision Log

<Key choices and their rationale. Added as decisions are made during the epic.
Format: **<decision>** — <why, what alternatives were considered>>
```

---

## Anti-patterns

- **No open questions at creation** — Every epic has unknowns. If you can't find any, you're not looking hard enough, or this isn't an epic.
- **Over-detailing "Later" items** — Resist the urge to plan everything. Details for later items will be wrong by the time you get to them.
- **Updating only the breakdown** — "What We Know" and "Open Questions" are the most valuable sections. They capture understanding, not just task lists.
- **Skipping the update interview** — Don't just check a box. Ask what was learned. The insight is more valuable than the checkbox.
- **Letting the issue go stale** — Update after every meaningful piece of work. A stale epic is worse than no epic — it gives false confidence.
