---
name: implement
description: Execute an approved architect design. Fans out neki-worker agents (kimi-k3) across the task DAG, gates every node on its oracle, verifies claims with neki-verifier. No commits. Use after /architect is approved.
user-invocable: true
arg-description: "<issue-number> (required). The issue holding the approved design."
---

# Implement

Execute an approved design. The design has a skeleton, a task DAG,
claims, and oracles. You coordinate. Code and models do the rest.

## Steps

1. Read the approved design from the issue. Note the stack layers.
2. Create the stack with `gh stack init <layer-names...>`. Work the
   layers bottom to top. Each layer's nodes land on its own branch.
   Run DAG nodes in dependency order. Independent nodes run in parallel.
   For each node, spawn a `neki-worker` with:
   - the shared brief on top (byte-identical across all workers)
   - the node's skeleton symbols, files, and oracle at the bottom
   - relevant excerpts pasted in, not pointers to docs
3. After each worker returns, run the node's oracle yourself, in bash.
   Build, test, lint. The oracle decides. Not the worker's say-so.
4. Oracle fails: steer the same worker with the failure output. It keeps
   its context. Two failures on the same node: stop and ask the human.
5. All nodes green: run `/deslop` on the full diff. Strip AI comment
   slop before any reviewer sees the code.
6. Spawn `neki-verifier` with the design's claims. Denied claims go
   back to step 4 with the evidence.
7. Report: changes per node, oracle results, claim verdicts, concerns
   the workers raised.
8. Per layer, the human reviews and merges bottom-up. New layer work
   starts after the layer below is reviewed. Use `gh stack rebase
   --upstack` after any mid-stack change. The gh-stack skill has the
   full command rules.

## Rules

- No commits. No pushes. The human commits after /pyramid-review.
- Check that exported signatures have doc comments. Missing contract
  comments fail the node, same as a failed build.
- Workers get excerpts, not reading lists. Paste the ten relevant lines.
- Keep your own context clean. Worker outputs return diffs and proof,
  not file contents.
