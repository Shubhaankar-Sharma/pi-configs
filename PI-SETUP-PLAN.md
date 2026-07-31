# pi setup — final plan v2

goal: fast > accurate > cheap. cheap follows fast.
mode: NEKI product creation. many epics, multi-PR efforts.

## 1. the one principle

intelligence is the expensive resource. everything that can be code, is code.
models only touch what requires judgment. expensive models see contracts.
cheap models see bodies. coordination, polling, gating = deterministic.

## 2. communication standard (base rule, goes in AGENTS.md)

all agents write simplified technical english (ASD-STE100 writing rules,
not the dictionary).

- max 25 words per sentence.
- active voice.
- one instruction per sentence.
- same word for the same thing. no synonym switching.
- technical names allowed. jargon is not.
- no filler. no long paragraphs.
- normal capitalization. no all-lowercase style.

## 3. design principles (APOSD, for implementers)

five checkable rules. baked into worker and reviewer prompts.
oracles check rule 5 mechanically.

1. **general-purpose interfaces.** one general method beats three special
   ones. a method shaped like one caller's operation is a red flag.
   "somewhat general-purpose": functionality serves today, interface is
   general enough for more. no generic frameworks.
2. **deep modules.** simple interface, powerful implementation. never split
   a function for length alone. never write a pass-through. depth beats
   length.
3. **no false abstractions.** if the caller must read the body to use the
   interface safely, the abstraction hides nothing. make the detail
   explicit instead.
4. **eliminate special cases.** design the normal case so the edge case
   needs no `if`. define errors out of existence before adding handlers.
5. **interface comments are contracts.** every exported signature gets a
   doc comment: intent, preconditions, invariants. the comment must make
   reading the body unnecessary. contract-only review depends on this.

## 4. model tiers

| layer | role | model |
|---|---|---|
| L0 | extensions: monitor, /cost, statusline, wrapper script | — |
| L1 | scout, verifier, oracle-runner | glm-5p2-fast / minimax-m3 |
| L2 | worker (implements DAG nodes) | kimi-k3, thinking high |
| L3 | architect, reviewer | opus-5 + gpt-5.6-sol (quorum) |
| L4 | juggernaut, consciously invoked, async only | fable-5 |

main session default: kimi-k3 / high.
quorum rule for contested decisions: opus-5 + sol + kimi-k3. three families.
one judge over cheap finders beats N expensive finders.
pin the model on every dispatch. unpinned = inherits session model = waste.

## 5. workflow (per epic)

1. **shape** — interactive, main session. brief → tracking issue.
2. **architect** — opus-5. skeleton (signatures + behavior comments) +
   task DAG + falsifiable claims (invariants first) + oracles per node.
   human gate.
3. **implement** — per DAG node: L1 scout gathers context once → L2 worker
   fills bodies with APOSD rules → deterministic oracle gates
   (build/test/lint + interface-comment check).
4. **review** — scaled harness (see §8). pack + diff in, findings out.
   opus-5 + sol consolidate.
5. **CI loop** — monitor extension detects failure → injects into session →
   same worker steered to fix → repeat. two flakes = escalate to human.
6. **pr-ready** — title/body rewrite, sync, undraft.
7. **retro** — what failed, update principles and skills. system learns.

## 6. context system (verified against repomix 1.17 + real NEKI repo)

measured on the shard-init worktree (vitess-scale monorepo):

| scope | tokens |
|---|---|
| whole repo, `--compress` | 11.5M (never fits) |
| minus tests/pb/testdata/docs, `--compress` | 4.9M (never fits) |
| one subsystem (src/pkg/pg, 310 files), `--compress` | 705K (fits kimi-k3/opus-5) |
| one commit's hot files (10 files, full bodies) | 114K |

conclusion: whole-repo never fits at NEKI scale. **the subsystem is the
unit of review context.** scope comes from the diff: hot files → their
module dirs.

repomix native features (verified, no build needed):
- `--stdin` — file list from stdin. hot-file mechanism is native.
- `--compress` — tree-sitter signature view.
- `--output-show-line-numbers` — findings cite file:line.
- churn sort is native: most-changed files go LAST (output note confirms;
  the --help text is wrong). cache-friendly ordering for free.
- `--ignore` globs, `--include-diffs`, `--token-count-tree`, gitignore
  respect, security scan of suspicious files.

**wrapper script** (`pack`, ~50 lines, ~/.pi/agent/bin/pack):
1. `git diff --name-only` (or arg) → hot files
2. layer 1: hot files, full bodies, `--stdin --output-show-line-numbers`
3. layer 2: subsystem scope (hot files' module dirs), `--compress`,
   ignore `**/*_test.go,**/*.pb.go,**/testdata/**`
4. layer 3: `--no-files` manifest of the whole repo (directory tree,
   nearly free. the map of everything)
5. concat, print token totals + model pick:
   <200K → sol, <800K → opus-5/kimi-k3, else narrow the scope

**critical operational rule:** `planetscale.com/` is gitignored inside
the vitess worktree. repomix run from the worktree root will silently
miss the private code. the wrapper must detect the right root (the dir
that owns the diff files) and run there.

**codecrucible binary** — installed as-is. deep security review path.
consciously invoked. not in the per-PR loop.

review workflow with the pack: the reviewer reads all three layers,
spots similar-logic candidates at signature level, then pulls real
bodies with its read tool to confirm. every file is represented via
layers 2+3. the heuristic decides resolution, never selection.

deferred until data says otherwise: Go import-graph chunking, custom
Go tool, tree-sitter beyond what repomix ships.

## 7. pyramid review, made real

- **claim ledger** — architect's claims + reviewer assumptions as data.
  verifiers confirm each against code. consolidation blocked in code until
  the ledger is green. the coordinator is code and cannot lose coverage.
- **oracle runner** — build/test/lint per DAG node + exported-signature
  doc-comment check. results gate the DAG.
- **scaled harness** — small PR: one finder + one verifier (ceiling).
  medium: unit reviewers per file + opus/sol consolidation.
  large or high-stakes: full pyramid with quorum.
- **two passes, different goals** — finders recall-tuned and generous.
  auditors precision-tuned, must prove the finding against real code.

## 8. fleet rules (from fleet-efficiency, folded into skills)

- scout once, brief many. never N agents rediscovering the repo.
- shared brief byte-identical at the top of every child prompt. task at
  the bottom. no timestamps, no run ids inside prompts.
- excerpt, don't point. paste the ten relevant lines. no "read X first".
- hand artifacts forward. structured output per stage. downstream stages
  do zero file reads unless their job is distrust.
- continue, don't respawn. steer the same child for fix loops. respawn
  only with prior diff + issue list in the prompt.

## 9. extensions (~/.pi/agent/extensions/)

- **cost.ts** — `/cost [days]`. by date, project, model. adapted from
  mattrobenolt/pi-configs (reads ~/.pi/agent/sessions JSONL).
- **statusline.ts** — footer: branch, model, session tokens, today total.
- **monitor.ts** — 60s poll on current branch: CI transitions + new
  unresolved review threads. injects via pi.sendUserMessage.
  transition-only, per-sha dedup, silent when idle.

## 10. agents (~/.pi/agent/agents/)

all: inheritSkills:false, inheritProjectContext:false,
systemPromptMode:replace, model pinned, STE output, APOSD rules where
relevant.

- **scout.md** — glm-5p2-fast. read-only recon. outputs context brief.
- **worker.md** — kimi-k3, thinking high. one DAG node. APOSD rules.
- **architect.md** — opus-5. skeleton + DAG + claims + oracles.
- **verifier.md** — glm-5p2-fast. confirm/deny claims vs code. re-reads
  code on purpose. returns verdict + file:line.
- **reviewer.md** — opus-5. contract-level review, APOSD lens, reads pack.
- **second-opinion.md** — gpt-5.6-sol. adversarial consolidation.

## 11. skills (~/.agents/skills/)

kept + rewritten lean: shape, architect, implement, pyramid-review,
pr-ready, retro, epic, investigate, deslop, formal-go, neki, postgres.

killed: orchestrate + herdr + tmux variants, my-review, iterate-review,
score-ir, pause, pickup, wrap-up, brainstorm, explore-plan, design,
onboarding, codex, deep-research, find-skills, gh-stack, mysql, vitess,
pr-review, council, review-plan, review-architecture, verify.

package skills (piolium, ponytail) untouched. zero cost until invoked.

## 12. settings.json

- defaultProvider fireworks, defaultModel kimi-k3, thinking high. (done)
- compaction: reserveTokens 8192, keepRecentTokens 16000.
- enabledModels: current list stays. terra removed (pareto-dominated).
- quietStartup: true.

## 13. build order

1. AGENTS.md rewrite (STE rule + cleaned style section)
2. extensions: cost, statusline, monitor
3. pack wrapper script + repomix install + codecrucible install
4. agents: the six .md files
5. skills: rewrite kept set, delete the rest
6. claim ledger + oracle runner (inside implement/pyramid-review skills)
7. settings.json updates

## 13b. known local patches (re-apply after `pi update`)

`dist/cli.js` in the installed pi package carries two edits:
1. Shebang: `#!/usr/bin/env -S node --dns-result-order=ipv4first
   --network-family-autoselection-attempt-timeout=5000`
2. A block after the shebang that sets the same flags into NODE_OPTIONS,
   so subagents (spawned via process.execPath) inherit them.

Reason: Node 24 races IPv6 and IPv4 with a 250ms window. This machine has
no IPv6 route. Fireworks IPv4 connect takes 84-271ms. Requests failed with
ETIMEDOUT at ~255ms. Anthropic and OpenAI connect in 10ms, so they never
tripped. Backup: `dist/cli.js.bak`. Also set in `~/.zshenv`.

## 14. v2, only if data says so

- ~~churn-ordered packing~~ resolved: native in repomix (most-changed last)
- Go import-graph chunking (if scoped packs overflow 800K)
- headless CI fixer for unwatched worktrees
- per-epic cost budgets
- cross-subsystem signature layer (if reviewers miss duplication that
  spans module boundaries)
