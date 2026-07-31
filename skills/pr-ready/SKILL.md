---
name: pr-ready
description: "Prepare a pull request for human review: rewrite the title and description from commits and the diff, sync the branch with main, flip the draft flag, resolve review threads that are outdated or whose findings have already been addressed, and minimize stale top-level review summaries and PR-level bot comments. Use whenever the user says /pr-ready, asks to 'make this PR ready for review', 'clean up this PR before review', 'mark this PR as ready', or otherwise signals they are done iterating and want to hand the PR off to a reviewer."
user-invocable: true
allowed-tools: Read, Bash, Grep
arg-description: "Optional PR number. Defaults to the PR for the current branch. Example: /pr-ready or /pr-ready 1234"
---

# PR Ready

Shape a pull request so a reviewer can orient in under a minute and start reading code: a scannable title, a description that says *what* changed and *why* without any boilerplate, a clean sync with main, the draft flag dropped, and stale review threads out of the way.

Reviewers spend a disproportionate share of their time just getting their bearings. A PR that lands with a vague title, a ten-section template full of unchecked boxes, and forty outdated review comments forces them to dig before they can even begin. Every step below exists to remove some of that friction — skipping a step undoes the point of running the skill.

Run the steps in the order given. A later step may depend on the PR state a prior step set up (e.g. the sync step may change commit SHAs that affect which review threads count as outdated).

## Prerequisites

If the working tree has uncommitted changes, stop and ask the user to commit or stash first. Do not stash on their behalf: silent stashing loses work if the rebase later aborts mid-way.

If any `gh` command later fails on authentication, stop and surface the error to the user — nothing downstream will work.

## Step 1: Identify the PR

If the user passed a PR number as an argument, use it. Otherwise resolve from the current branch:

```bash
gh pr view --json number,title,body,isDraft,url,headRefName,baseRefName,state
```

If no PR exists for the current branch, stop — this skill assumes the PR is already open on GitHub.

If the number passed points at a PR whose branch is not the current checkout, run `gh pr checkout <N>` first so local operations (diff, rebase, merge) act on the right branch.

Hold on to: `number`, `isDraft`, `baseRefName`, `headRefName`, `title`, `body`, `url`. Print one line: `Preparing PR #<N>: <title>`.

## Step 2: Run the project's pre-PR target

Many projects expose a single command that runs codegen, formatters, and linters together — e.g. `make ci`, `make pre-pr`, `npm run pre-push`, `pnpm check`, `cargo fmt && cargo clippy`, `pre-commit run --all-files`. If the project has one (look in the README, `Makefile`, `package.json` `scripts`, or `CONTRIBUTING.md`), run it now. The final state of the branch needs to be one the project considers clean — generated files in sync with source, lint passing — before it is handed off.

If the project has no such target, skip this step.

- **Fails** → stop. Surface the output to the user; do not proceed.
- **Produces a working-tree diff** → commit the regenerated files and push, then continue. The tree was clean before this step ran (prereq), so `git add -A` here only captures what the build tooling just produced:

  ```bash
  git add -A
  git commit -m "Regenerate generated files"
  git push
  ```

  Use a more specific subject if the output makes the target obvious (e.g. `Regenerate proto`, `Run formatter`, `Update lockfile`). Keep it to a single line ≤50 chars, imperative mood, capitalized, no trailing period — the same conventions as any other commit.

- **Clean** → continue.

## Step 3: Rewrite the title and description

Gather the material you are summarizing from:

```bash
git fetch origin
git log --reverse origin/<baseRefName>..HEAD
git diff origin/<baseRefName>...HEAD --stat
```

Then read the diff itself — but decide how to read it based on size:

- **Small diff (a few hundred lines, a handful of files)** → read it directly in this context with `git diff origin/<baseRefName>...HEAD`.
- **Large diff (thousands of lines, or many files, or the `--stat` shows large generated/vendored blocks)** → delegate summarization to a subagent rather than loading the whole diff into this context. Use the `Agent` tool with the `general-purpose` subagent type. Give it the commit log, the `--stat` output, and access to read the full diff, and ask it to return a structured summary:

  - 3–8 bullets describing what changed, ordered by importance for a reviewer
  - A flag on each bullet: "logic" (read closely) vs. "mechanical" (trust the diff)
  - Any non-obvious details a reviewer should know (surprising behavior changes, API breaks, subtle invariants relied on)
  - A one-sentence hypothesis for the *Why*, drawn from commit messages; explicitly flag uncertainty if the commits do not state motivation

  The subagent protects this context from the diff's token weight and can read individual files on demand. Use its output as the raw material for the *What* and *Why* sections below — do not paste it verbatim; rewrite it into the reviewer-facing voice.

### Title

Format: `<component>: <one-liner>` — total length under 100 characters.

The component is the primary subsystem or package touched by the PR — derived from the code, not from a generic label. Pick the right word from the project's own vocabulary by scanning the diff: top-level package, module, or service name (e.g. `Auth`, `Scheduler`, `Storage`, `CLI`, `Docs`). If the project has an established convention for PR titles — visible in `git log --oneline origin/<baseRefName>` — match it. Capitalize the first letter of the component; no trailing period.

The one-liner after the colon describes what the PR accomplishes, in imperative mood — think of it as a commit subject for the whole branch.

If the existing title already fits this shape and accurately reflects the PR, leave it alone — a needless rewrite churns notifications for nothing.

If the one-liner plus component runs past 100 chars, trim the one-liner rather than the component. The component is what makes the title scannable in a PR list.

### Body

Use exactly these two headings, in this order, and nothing else:

```markdown
## What

…

## Why

…
```

**What** — describe what the PR changes. Scale the length to the diff: a one-line bugfix earns two lines of *What*; a sprawling refactor earns a bulleted list, possibly with sub-bullets. Call out anything a reviewer would want to know before reading the code — surprising behavior changes, subtle invariants relied on, API breaks, anything that is not obvious from the filename alone. Gloss over large mechanical changes with a short note ("bulk renamed `foo` to `bar` across the codegen package — skim") rather than enumerating them file by file. The point is to tell the reviewer *where to look closely* and *where to trust the diff*.

**Why** — explain the motivation. What problem does it solve, what goal does it achieve, what was broken or missing? One short paragraph is usually enough; two if there is genuine context the code will not reveal. If the title already says it, keep the *Why* to a single sentence.

**No hard-wrapping.** The *What* and *Why* sections do not need linebreaks at 72 characters or any other column. This is a GitHub PR description body — rendered as Markdown, reflowed by the browser — not a git commit message. Write each paragraph as one continuous line and let GitHub handle the wrapping. Use linebreaks only to separate paragraphs or list items, never to wrap prose.

### Issue references

Most PRs are opened against a tracking issue or in the orbit of related ones. Make the relationship explicit in the body so the issue tracker links the PR both ways and so the reviewer can find the context without digging.

GitHub auto-links `#N` anywhere in the body. Two conventions matter:

- **`Fixes #N`** (or `Fixed`, `Closes`, `Resolves` — all case-insensitive, all equivalent) — the issue auto-closes when the PR merges. Use for the issue this PR was opened to resolve. Pick one keyword and stick with it across the project; `Fixes` is the most common.
- **`References #N`** — the issue is related context but the PR does not close it. Use for adjacent issues, parent epics, sub-issues this PR contributes to but doesn't finish, or anything you want cross-linked without auto-close on merge.

Find candidates from:

- `./tmp/last-pause.json` if it exists — under The Process workflow this holds the tracking issue number for the branch.
- Commit messages on the branch (`git log origin/<baseRefName>..HEAD`) — scan for "issue #N", "fix #N", "see #N", or bare `#N` mentions.
- The branch name if it encodes an issue number (e.g. `issue-1234-...`, `1234-rename-foo`).
- The lead, if none of the above turn anything up but you suspect a tracking issue exists. Ask before guessing — auto-closing the wrong issue on merge is noisy to undo.

Add the references as a short paragraph at the end of the body, after *Why*. One keyword per line, hash-symbol form (not URLs — they break the auto-link and the cross-reference on the issue page):

```markdown
Fixes #1234
References #1187, #1190
```

Multiple issues under the same keyword can comma-separate on one line, or split across lines — either renders. **Do not** mix verbs on one line (`Fixes #1234, References #1187` is ambiguous to GitHub's parser); keep them on separate lines.

If there is no related issue, skip this section entirely — an empty placeholder is noise.

### Do not include

Strip any pre-existing `## Test plan`, `## Test Plan`, `## Testing`, `## Verification`, `## Review`, `## Review checklist`, or similar sections. Do not re-add them under different names. They are boilerplate that adds length without saying anything the *What* doesn't already cover.

### Apply

Write the new title and body:

```bash
gh pr edit <PR> --title "<new-title>" --body-file ./body.md
```

Pass the body via `--body-file` (or a heredoc) — writing multi-line markdown via `--body "..."` risks shell-quoting surprises. Never escape backticks in the body; that breaks GitHub's markdown renderer.

## Step 4: Mark ready for review (if draft)

If `isDraft == true`:

```bash
gh pr ready <PR>
```

If it was already non-draft, skip this step.

## Step 5: Sync with main, if out of date

Check whether main has moved past the branch's merge base:

```bash
git fetch origin
git rev-list --count HEAD..origin/<baseRefName>
```

If the count is zero, skip this step.

Otherwise, pick rebase or merge based on the branch's existing shape:

```bash
git log origin/<baseRefName>..HEAD --merges --oneline
```

- **Output is empty (no merge commits on the branch yet)** → rebase:

  ```bash
  git rebase origin/<baseRefName>
  git push --force-with-lease
  ```

  Do not squash. The goal is to replay the branch's commits on top of the new main, preserving the branch's own history.

- **Output is non-empty (branch already has merge commits)** → merge, do not rebase:

  ```bash
  git merge origin/<baseRefName> -m "Merge main"
  git push
  ```

  Once a branch has a merge commit, rebasing would rewrite history the merge already stitched together and invalidate SHAs that reviewers have already referenced. Stay consistent — keep merging.

If the rebase or merge hits a conflict, stop and hand back to the user. Do not try to resolve conflicts autonomously — the author is the right person to decide the semantic merge, not this workflow.

## Step 6: Resolve review threads

GitHub review comments belong to *review threads*. Two kinds of unresolved threads add noise to a PR handed off for human review, and pr-ready resolves both:

1. **Outdated threads** — the code the thread points at has since been rewritten (rebased, amended, force-pushed over).
2. **Addressed review-report threads** — line comments posted by review-bots or reviewer agents (e.g. the `/pr-review` skill, Bugbot, Cursor, etc.) where the implementer has since landed a change that addresses the finding.

Read the repo's `owner/name` from `gh pr view --json url,headRepository` or from `git remote get-url origin`.

### 6a. Fetch threads with enough context to judge

Pull the threads with their comments, file paths, lines, and authors — you'll need all of this to triage in the next sub-step:

```bash
gh api graphql -F owner=<owner> -F repo=<repo> -F pr=<N> -f query='
  query($owner:String!, $repo:String!, $pr:Int!) {
    repository(owner:$owner, name:$repo) {
      pullRequest(number:$pr) {
        reviewThreads(first:100) {
          nodes {
            id
            isResolved
            isOutdated
            path
            line
            originalLine
            comments(first:20) {
              nodes {
                body
                author { login }
                createdAt
              }
            }
          }
        }
      }
    }
  }'
```

If the PR has more than 100 threads, paginate with the GraphQL `endCursor`.

The mutation used to resolve a thread, referenced below, is:

```bash
gh api graphql -F threadId=<id> -f query='
  mutation($threadId:ID!) {
    resolveReviewThread(input:{threadId:$threadId}) {
      thread { id isResolved }
    }
  }'
```

### 6b. Resolve outdated threads

For each thread where `isOutdated == true` and `isResolved == false`, run the mutation. The thread points at lines that no longer exist in the diff, so there is no live conversation to hide.

### 6c. Resolve addressed review-report threads

For each thread where `isResolved == false` and `isOutdated == false`, decide whether it is a *review report* comment and whether it has been *addressed*. Only resolve if both are true.

**Identify review-report comments.** Signals that a thread is a bot/agent review report rather than a live human discussion:

- The first comment's `author.login` is a known review-bot account (`cursor[bot]`, `bugbot[bot]`, `coderabbitai[bot]`, `github-actions[bot]`, etc.).
- The comment body has the structural shape of a review finding: a severity tag (`P0`, `P1`, `P2`, `nitpick:`, `Bug:`, `Issue:`, `Suggestion:`), a "why it matters" paragraph, and a suggested fix or direction.
- The thread has no replies, or only the bot's own follow-ups — no human back-and-forth.

If the thread reads like a live discussion between humans (questions, answers, debate, "let me know what you think"), it is **not** a review report. Skip it; resolving it would hide a conversation.

**Decide whether the finding has been addressed.** For each candidate review-report thread:

1. Note the file `path` and `line`, and the `createdAt` of the first comment.
2. Look at the diff for that file/line **since the comment was posted**:

   ```bash
   git log --since=<createdAt> --oneline -- <path>
   git log -p --since=<createdAt> -- <path> | head -200
   ```

3. Read the comment's actual finding, then read the current state of the surrounding code:

   ```bash
   sed -n '<line-10>,<line+10>p' <path>
   ```

4. Make the judgment call: does the current code resolve the concern the comment raised?

   - **Clearly addressed** (the specific suggestion was applied, or an equivalent fix landed) → resolve.
   - **Clearly not addressed** (the code still has the issue, or no commits touched the area) → leave unresolved.
   - **Ambiguous** (the area was touched but you can't tell whether the fix maps to the finding) → leave unresolved. Err on the side of *not* resolving when the call is unclear; a stale unresolved thread is a small cost, a wrongly resolved one hides feedback the human reviewer needed to see.

For threads that survive the test, run the resolve mutation.

**Never resolve a thread authored by a human**, regardless of how it is phrased. Human review comments are the human reviewer's working set; pr-ready does not get to clear them.

### 6d. Report

Report the counts separately so the user can see what happened:

```
threads resolved: <K-outdated> outdated, <K-addressed> addressed-report
threads left unresolved: <K-live> live / <K-ambiguous> ambiguous
```

## Step 7: Minimize stale top-level comments

Step 6 cleared *line-anchored* review threads. Two more kinds of comment add timeline noise that line-thread resolution doesn't touch:

1. **Top-level review summaries** — the body of a `gh pr review` submission (the summary text shown above the review's inline comments). Old rounds' summaries — "deep review of #N — 3 comments", "## Iterate-review P2 summary", a Cursor Bugbot summary tied to a now-superseded commit — stay visible in the conversation timeline after the findings have been addressed.
2. **PR-level issue comments** — comments posted via `gh pr comment` or directly against the PR's issue endpoint. These show up the same way as review summaries: standalone in the conversation timeline. They include the implementer's own per-round status updates, automated CI bookkeeping, and any status post whose load-bearing content has since been superseded.

For both, the fix is the same: collapse with `minimizeComment(classifier: RESOLVED)`. The comment stays in the history (clickable to expand) but stops occupying timeline space.

### 7a. Pull review summaries and PR-level comments

Top-level review bodies (review summaries):

```bash
gh api graphql -F owner=<owner> -F repo=<repo> -F pr=<N> -f query='
  query($owner:String!, $repo:String!, $pr:Int!) {
    repository(owner:$owner, name:$repo) {
      pullRequest(number:$pr) {
        reviews(first:50) {
          nodes {
            id
            state
            submittedAt
            body
            isMinimized
            author { login }
          }
        }
      }
    }
  }'
```

PR-level issue comments — note `node_id` (GraphQL) vs `id` (REST); the mutation in 7c needs `node_id`:

```bash
gh api repos/<owner>/<repo>/issues/<N>/comments --paginate \
  --jq '.[] | {node_id, user: .user.login, created_at, body}'
```

### 7b. Decide what to minimize

For each candidate (review summary or PR-level comment):

- **Skip if already minimized.** `isMinimized == true` for reviews; for issue comments, the REST response doesn't surface this directly — query the GraphQL `IssueComment` if you need to confirm.
- **Skip if the body is empty.** Review submissions with `bodyLen == 0` carry only inline comments and don't appear standalone in the timeline; there is nothing to collapse.
- **Skip human comments engaged in active discussion.** Same rule as Step 6c. A bot/agent summary that has been superseded is the target; a human's "let's discuss" is not.
- **Minimize** if the body is a review-bot or reviewer-agent summary, or a status post whose findings have all been addressed in subsequent commits or replies. Common shapes: round-N review summaries, "## Iterate-review P\* summary" / "## Review Summary (round N)", Bugbot summaries tied to a superseded commit, the implementer's per-item resolution log from a previous round.

The judgment is the same as the line-thread one: would a fresh reviewer reading the timeline benefit from this comment being collapsed-but-recoverable? If yes, minimize.

### 7c. Run the mutation

```bash
gh api graphql -F subjectId=<id> -f query='
  mutation($subjectId:ID!) {
    minimizeComment(input:{subjectId:$subjectId, classifier:RESOLVED}) {
      minimizedComment { isMinimized minimizedReason }
    }
  }'
```

**The classifier must be inlined as the literal enum value, not parameterized.** Passing it as `-F classifier=RESOLVED` and referencing `$classifier:ReportedContentClassifier!` in the mutation fails with `ReportedContentClassifier isn't a defined input type`. The API accepts the literal `RESOLVED` directly inside the input object.

`<id>` for a review summary is the review's GraphQL `id` from 7a's query (e.g. `PRR_kwDO...`). For a PR-level issue comment, it is the `node_id` from the REST response (e.g. `IC_kwDO...`) — *not* the numeric REST `id`.

### 7d. Report

Report alongside the thread count from Step 6:

```
threads resolved:    <K-outdated> outdated, <K-addressed> addressed-report
summaries minimized: <K-reviews> review summaries, <K-issue> PR-level comments
```

## Step 8: Final summary

Print a compact single-block summary:

```
PR #<N> — <url>
  title:       <new-title>             (or "unchanged")
  description: rewrote                  (or "unchanged")
  pre-PR:      clean                    (or "regenerated <files>" / "no target")
  draft:       ready                    (or "n/a — already ready")
  sync:        rebased                  (or "merged" / "already up to date")
  threads:     resolved <K-outdated> outdated, <K-addressed> addressed-report  (or "none to resolve")
  summaries:   minimized <K-reviews> review summaries, <K-issue> PR-level comments  (or "none to minimize")
```

That is the handoff to the reviewer.
