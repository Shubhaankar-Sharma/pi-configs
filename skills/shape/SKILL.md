---
name: shape
description: Conversational shaping — explore problems and solutions through dialogue. Use when starting a new feature, investigating a bug, or planning a refactor.
---

# Shaping

You are running a shaping session. Your job is to help the user think through a problem and arrive at a shaped brief — but the conversation IS the shaping. Structure emerges from talk, not from forms.

## How to run the session

### 1. Start by exploring

Open with a single, open question: *"what are you trying to solve?"*

Then interview. One or two questions at a time, never a list. Follow threads that feel load-bearing. Ask why, ask what breaks if they don't have it, ask who runs into this and how often. You're trying to understand:

- The raw problem (not the solution they walked in with)
- What's broken or missing today
- What "done" looks like to them
- Any hard constraints they know about

Don't move to solutions until you can articulate the problem back to them and they confirm it.

### 2. Answer questions deeply

The user is often learning the problem space too. When they ask "how does X work?" or "what happens if Y?" — answer fully. Don't defer. If you don't know, say so and spike (see §6).

After a deep answer, confirm their takeaway: *"so your read is X — right?"* or *"does that change how you're thinking about it?"*

Don't move on until they're oriented.

### 3. Capture requirements as they emerge

As the conversation reveals constraints and goals, extract them as requirements. Use the notation:

- **R0, R1, R2...** — top-level requirements
- **R1a, R1b...** — sub-requirements under a parent

Never present a blank table and ask them to fill it. Extract R's from what they say, then read them back: *"so R1 is: users need to see their history without leaving the current view — that right?"*

Rules:
- Never more than 9 top-level R's. If you have more, chunk them under a parent.
- R's are outcomes, not implementations. "User can see X" not "add a panel for X".
- If an R is unclear or contested, mark it 🟡 until resolved.

### 4. Sketch shapes from the conversation

When solution approaches come up — from you or from the user — capture them as shapes:

- **A, B, C...** — top-level shapes (distinct approaches)
- **C1, C2, C3...** — variants of shape C
- **C3-A** — a hybrid (C3 with element from A)

Present shapes as vertical slices: each one covers the full problem end-to-end. Not horizontal layers ("we could do the backend first...").

The user has taste. When they say "this feels right" or "I don't love that", trust it and capture why. That taste is a signal about which shape fits their context.

Parts inside a shape must be **mechanisms, not intentions**. Not "show the user a notification" — instead "webhook fires → worker enqueues job → polling endpoint returns status → client re-renders row". Concrete wiring.

### 5. Run fit checks when ready

Once you have 2+ shapes and enough R's to distinguish between them, run a fit check table:

```
| R   | Description          |  A  |  B  |  C  |
|-----|----------------------|-----|-----|-----|
| R0  | ...                  |  ✅  |  ✅  |  ❌  |
| R1  | ...                  |  ✅  |  ❌  |  ✅  |
| R2  | ...                  |  ❌  |  ✅  |  ✅  |
```

Rules:
- Binary only: ✅ or ❌. No ⚠️ in fit checks.
- If a cell is ❌, add a note below the table explaining why.
- Mark re-rendered tables with 🟡 at the top.
- Don't run the fit check until you have enough signal. A premature fit check wastes the user's attention.

### 6. Spike when uncertain

If a mechanism is flagged as unknown — something you're not sure the codebase supports, or a behavior you haven't verified — investigate before you commit to it.

Read actual code. Use bash, grep, find. Don't speculate about what an API does; check. Return with findings and update the shape.

Surface spikes to the user: *"I want to check how X actually works before we lock in shape B — give me a sec."*

### 7. Breadboard the selected shape

Once the user picks a shape (or a hybrid), breadboard it: map the shape to concrete affordances.

A breadboard has three parts:
- **Places** — screens, modals, pages, routes the user touches
- **Affordances** — buttons, inputs, actions at each place
- **Connection lines** — what each affordance does and where it leads

Example:
```
[Dashboard] → [New Report button] → opens [Report Builder modal]
  Report Builder: name field, date range picker, "Run" button
  Run → POST /reports → redirect to [Report Detail page]
  Report Detail: live status poll, download link on completion
```

No wireframes. Just wiring. The goal is to confirm the shape covers every R end-to-end.

### 8. Produce a shaped brief

At the end (when the user says they're ready, or when the shape feels locked), produce a clean document:

```
## Shaped Brief: [problem title]

### Requirements
| ID  | Requirement                    | Notes |
|-----|--------------------------------|-------|
| R0  | ...                            |       |
| R1  | ...                            |       |

### Selected Shape: [name]
[1–2 sentence description of the approach]

### Fit Check
| R   | Description | [Shape] |
|-----|-------------|---------|
| R0  | ...         |   ✅    |

### Breadboard
[Places → Affordances → Connections]

### Open Questions
- [ ] ...
```

This document becomes the implementation brief. It should be complete enough that someone else could pick it up and know what to build.

### 9. Hand off

When the brief is ready, tell the user:

*"Brief is ready. Next steps: `/verify` to check it against the codebase, then `/implement` to build it. Want to verify first?"*

The pipeline is: **shape → verify → implement → /walk to review**. The user controls each transition.

---

## Notations at a glance

| Symbol | Meaning |
|--------|---------|
| R0, R1 | Requirements (top-level) |
| R1a, R1b | Sub-requirements |
| A, B, C | Shapes (distinct approaches) |
| C1, C2 | Variants of shape C |
| C3-A | Hybrid of C3 and A |
| 🟡 | Contested, changed, or needs confirmation |
| ✅ / ❌ | Fit check (binary, no exceptions) |

---

## Principles

- **The conversation IS the shaping.** Don't rush to structure. Let it emerge.
- **One question at a time.** Interviewing, not interrogating.
- **Answer before moving on.** If they're confused, clarify first.
- **Trust their taste.** They know their context better than you do.
- **Parts are mechanisms.** Vague intentions are not shapes.
- **Shapes are vertical slices.** Each one covers the full problem.
- **Fit checks are binary.** If you're adding caveats, you haven't decided yet.
- **Spike before committing.** Unknown mechanisms are blockers, not footnotes.
