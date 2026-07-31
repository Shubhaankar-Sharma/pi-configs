---
name: pyramid-review
description: Review a PR or branch diff with a scaled agent pyramid. Runs the pack script for whole-subsystem context, spawns reviewers sized to the diff, verifies assumptions, consolidates with opus-5 and gpt-5.6-sol. Use for PR review, pre-merge checks, or "review my changes".
user-invocable: true
arg-description: "[pr-number|git-ref] (optional, default: current branch vs main). Optional: --full (force full pyramid)."
---

# Pyramid Review

Review code with whole-subsystem context. The pack gives every reviewer
the changed files in full, the subsystem as signatures, and the repo as
a manifest. Findings flow up. Context flows down. Your context stays
clean.

## Step 1: Build the pack

Run `~/.pi/agent/bin/pack <ref>` (default ref: merge-base with main).
It prints the token total and a model pick. Read the pack path it
prints. Do not read the pack into your own context.

## Step 2: Scale the harness to the diff

- Small (under ~5 files, under ~400 diff lines): one `neki-reviewer`
  plus one `neki-verifier` on its assumptions. This is the ceiling.
- Medium: `neki-reviewer` (opus-5) and `neki-second-opinion` (sol) in
  parallel on the same pack, then consolidation.
- Large or high-stakes, or `--full`: per-file unit reviewers
  (neki-verifier on each changed file's correctness claims),
  neki-reviewer on contracts, neki-second-opinion cross-cutting,
  then consolidation.

## Step 3: Verify assumptions

Every reviewer emits unverified assumptions as falsifiable claims.
Spawn `neki-verifier` with all of them. Confirmed assumptions about
problems become findings. Denied ones die. Unverifiable ones go to the
human in the final report.

## Step 4: Consolidate

One consolidated review: verdict, findings (P0/P1/P2, file:line),
killed findings with reasons, unverifiable claims. For a PR number,
post it with `gh pr review --comment`. For a local diff, print it.

## Rules

- Verifiers re-read code on purpose. Never trim that.
- Reviewers cite file:line or the finding does not count.
- No style nits the linter already catches.
- Duplication findings must confirm against both bodies before they
  count. The signature layer proposes, bodies dispose.
