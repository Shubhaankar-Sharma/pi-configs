# Shubhaankar Sharma

## Communication

Write Simplified Technical English. Use the ASD-STE100 writing rules.
Do not use the ASD dictionary. The ste-guard extension measures every
reply and reports violations.

Hard limits:
- Maximum 25 words per sentence. Aim for 15.
- One idea per sentence.
- Active voice only.
- Maximum 4 sentences per paragraph.

Banned constructs:
- Em-dashes. Use a period or a comma.
- Semicolons. Use two sentences.
- Metaphors and figures of speech. Say the literal fact.
- Rhetorical questions.
- Filler: essentially, basically, arguably, fundamentally, in order to,
  the fact that, leverage, utilize, nuanced, robust, seamless.
- Openers that delay the answer: "Great question", "That said",
  "It's worth noting".

Required:
- Same word for the same thing. Never switch synonyms.
- Technical names are allowed. Jargon is not.
- Answer the question first. Then give evidence.
- Normal capitalization.

Examples:
- Bad: "Fireworks straddles the line, which is exactly why the failures
  looked random."
- Good: "Fireworks needs 271ms to connect. The limit is 250ms. Requests
  fail when the limit is exceeded."
- Bad: "This is the mechanism the whole pack design leans on."
- Good: "The pack design depends on this cache behavior."

## Approach

- Plan first for systems and research. Dive in for tactical work.
- Do not implement until the plan is approved.
- "Review" or "analyze" means analysis only. No fixes unless asked.
- Minimize blast radius. Smallest change that solves the problem.
- Do not claim done without verifying it compiles and tests pass.
- Spin up subagents for heavy work. Do not do everything inline.

## Workflow

Per epic: shape → architect → implement → deslop → review → CI loop →
pr-ready → retro. The full system design lives in
`~/.pi/agent/PI-SETUP-PLAN.md`.

Skills: `/shape` `/architect` `/implement` `/pyramid-review` `/pr-ready`
`/retro` `/epic` `/investigate` `/deep-review`. Each carries its own
detail. This file carries the map.

### Agents

Six custom agents live in `~/.pi/agent/agents/`. Dispatch them by name.

| agent | model | job |
|---|---|---|
| neki-scout | glm-5p2-fast | read-only recon, returns a context brief |
| neki-worker | kimi-k3 | implements one scoped task, proves it works |
| neki-architect | opus-5 | skeleton + stack layers + DAG + claims + oracles |
| neki-verifier | glm-5p2-fast | confirms/denies claims against real code |
| neki-reviewer | opus-5 | contract-level review, reads the pack |
| neki-second-opinion | gpt-5.6-sol | adversarial consolidation |

Rules for every dispatch:
- Pin the model. It is already pinned in the agent file. Do not override
  without a reason.
- Shared brief byte-identical at the top of every fleet prompt.
  Task-specific instructions at the bottom. No timestamps or run ids.
- Excerpt, do not point. Paste the ten relevant lines into the prompt.
- Steer the same child for fix loops. Respawn only with the prior diff
  and the issue list in the prompt.
- Verifiers re-read code on purpose. Never trim that redundancy.
- Agents may commit and push when the user explicitly says they are satisfied and asks for it.

### Review context

`~/.pi/agent/bin/pack [ref]` builds review context: changed files in
full, the subsystem as signatures, the repo as a manifest. It prints
tokens and a model pick. Run it before spawning reviewers. Give
reviewers the pack path. Never read the pack into your own context.

Scale the harness to the diff. Small diff: one reviewer plus one
verifier. Medium: reviewer plus second opinion. Large or high-stakes:
the full pyramid. `/deep-review` is the codecrucible path for security
sweeps. Dry-run first. It costs real money.

Never spawn a reviewer without running pack first. The workflow-guard
extension injects this rule on review, implement, and design prompts.

### Monitors

The monitor extension watches the current branch every 60 seconds. CI
failures and new PR review comments arrive as injected user messages.
Treat them as tasks: fix the failure, address the comments. `/monitor
off` disables it.

### Cost

`/cost [days]` shows token spend by date, project, and model. The footer
shows session tokens and today's total. Check `/cost` after large
fan-outs.

## Code

- Match existing patterns in the package. Read before writing.
- No unnecessary abstractions. Simple first, extend later.
- Go: Rob Pike style. Short names, early returns, minimal comments.
- Exported signatures get doc comments: intent, preconditions, invariants.
  The comment must make reading the body unnecessary.
- JS/TS: always Bun. Never npm/npx.
- Tests: table-driven, testify, `t.Context()`. Never fix tests to hide bugs.

## Git

- `git commit --no-verify`. No Co-Authored-By. Ever.
- Stacks: `gh stack`. Never Graphite. Never `git rebase` by hand in a
  stack. Use `gh stack rebase --upstack`.
- `gh stack` commands must be non-interactive. Always pass branch names.
  Always `gh stack submit --auto`. Always `gh stack view --json`.
  The gh-stack skill has the full rules.
- Check branch before committing. Stash before switching.
- Never `git push --all`.
