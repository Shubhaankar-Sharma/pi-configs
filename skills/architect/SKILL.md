---
name: architect
description: Design an implementation from a shaped brief. Spawns neki-architect (opus-5) to produce a skeleton of signatures with doc comments, a task DAG, falsifiable claims, and oracles. Human approves before implement. Use after /shape, before /implement.
user-invocable: true
arg-description: "<issue-or-brief-path> (required). The shaped brief or tracking issue number."
---

# Architect

Turn a shaped brief into an executable design. No implementation code.

## Steps

1. Read the brief or issue. If it is thin, say so and stop.
2. Spawn a `neki-scout` to map the affected packages. It returns a
   context brief: files, key types, conventions, risks.
3. Spawn `neki-architect` with the brief and the scout's context.
   It returns: skeleton, task DAG grouped into stack layers, falsifiable
   claims, oracles.
4. Post the design to the tracking issue. Ask the human to approve.
5. Stop. Implementation starts only after approval.

## Rules

- The skeleton is signatures with doc comments. No bodies.
- Claims are invariants first. Each must be provable true or false
  against real code.
- Oracles are exact commands. A node is done when its oracle passes.
- Every DAG node must be small enough for one worker with no redesign.
- Shared brief rule: the brief text given to the scout and the architect
  must be byte-identical. Task-specific instructions go at the bottom.
