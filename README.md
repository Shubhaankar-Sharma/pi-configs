# pi-configs

Agent workflow for large Go monorepos. Tiered models, deterministic review
context, and cost observability.

## What is here

| path | needs pi? | what it does |
|---|---|---|
| `bin/pack` | no | builds three-layer review context from a git diff |
| `extensions/cost.ts` | yes | `/cost [days]`: spend by date, project, model, plus cache savings |
| `extensions/statusline.ts` | yes | footer: context fullness, session cost, today cost, cache hit rate |
| `extensions/monitor.ts` | yes | polls CI and PR review comments, injects them into the session |
| `extensions/ste-guard.ts` | yes | measures reply prose against writing rules, feeds violations back |
| `extensions/workflow-guard.ts` | yes | injects workflow rules when a prompt asks for review or implementation |
| `agents/*.md` | yes | six subagents with pinned models |
| `skills/*` | yes | architect, implement, pyramid-review, retro, deep-review |

## bin/pack

Works with any agent harness. Needs `git`, `bun`, and repomix (fetched by
`bunx` on first run).

```bash
pack              # diff against merge-base with main
pack HEAD~3       # diff against a ref
pack --staged     # staged changes only
pack --stats      # usage history and pack size health
```

Writes `.pi/pack.xml` in the repo root and prints a token estimate plus
which model fits. Three layers:

1. changed files, full bodies, line numbers
2. the surrounding subsystem, signatures only (tree-sitter strips bodies)
3. the whole repo as a file manifest

A reviewer reads the file, then pulls specific bodies with its own read
tool. Every file in the repo is represented. The heuristic decides
resolution, never relevance.

Measured on a vitess-scale monorepo: 280K to 790K tokens per review.
Whole-repo compressed would be 11.5M, which fits nothing.

Layer 2 narrows itself: it tries the module directory, then a deeper path,
then siblings of the changed files, then drops with an explicit note. It
never exceeds the budget silently.

## Install

```bash
git clone <this repo> ~/pi-configs

# pack: put it on PATH
ln -s ~/pi-configs/bin/pack ~/.local/bin/pack

# pi users: extensions, agents, skills
ln -s ~/pi-configs/extensions/* ~/.pi/agent/extensions/
ln -s ~/pi-configs/agents/* ~/.pi/agent/agents/
ln -s ~/pi-configs/skills/* ~/.agents/skills/
```

Restart pi after linking extensions. The agent files pin specific models.
Change them to models you have enabled.

## Model tiers

The point of the split: cheap models do recon and verification, expensive
models judge contracts.

| agent | model | job |
|---|---|---|
| scout | glm-5p2-fast | read-only recon, returns a context brief |
| worker | kimi-k3 | implements one scoped task, proves it works |
| architect | opus-5 | skeleton, task DAG, claims, oracles |
| verifier | glm-5p2-fast | confirms or denies claims against real code |
| reviewer | opus-5 | contract-level review, reads the pack |
| second-opinion | gpt-5.6-sol | adversarial consolidation |

## Notes

Session JSONL files carry per-message token usage and cost. Both pi
(`~/.pi/agent/sessions/`) and Claude Code (`~/.claude/projects/`) write
them. `cost.ts` reads pi's. A 30-line Node script reads Claude Code's.
Use them before guessing about spend or failures.

If you see intermittent instant timeouts on one provider only, check
Node's happy-eyeballs. Node 24 races IPv6 and IPv4 with a 250ms window per
family. A dead IPv6 route plus a far provider means requests fail at
~255ms. Fix:

```bash
export NODE_OPTIONS="--dns-result-order=ipv4first --network-family-autoselection-attempt-timeout=5000"
```

## extensions/factory

An autonomous PR factory. Watches a tracker issue, dispatches worker runs
(Cursor cloud or local), reviews the resulting PRs, and records every step
in a SQLite event log so `/factory why` can explain any decision.

```bash
cd extensions/factory && bun install   # node_modules is gitignored
```

Needs `CURSOR_API_KEY` for cloud runs and `LINEAR_API_KEY` for Linear sync.
Both optional. Without them the factory runs local dispatch only.
