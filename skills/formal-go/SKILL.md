---
name: formal-go
description: "Meta-thinking framework for writing Go where bugs cause real damage. Enforces invariant discovery, state machine extraction, atomicity boundaries, and property-based testing."
user-invocable: true
allowed-tools: Read, Bash, Grep, Glob
arg-description: "No arguments. Invoke when writing or reviewing Go code in critical systems."
---

# Formal Go

Every system has invariants. Most are implicit. Implicit invariants are the #1 source of subtle bugs in generated code. This framework: **find the invariants, write them down, enforce them mechanically.**

## Decision Triggers

Read the relevant phase file from `phases/` in this skill directory based on what you see:

| You see... | Read phase... |
|---|---|
| I/O mixed into protocol logic | `p1-boundaries.md` |
| Two writes with no atomicity story | `p2-atomicity.md` |
| String/bool encoding state | `p3-state-machine.md` |
| Mutable struct with no invariant checker | `p4-invariants.md` |
| `select` statements, retry logic, non-deterministic choices | `p5-nondeterminism.md` |
| Operations in loops, multi-step workflows, cached state | `p6-failure-modes.md` |
| Tests only cover happy path | `p7-properties.md` |
| Reviewing AI-generated code | `p8-review-checklist.md` |

Read only the phases that apply. Most tasks need 2-3 phases, not all 8.
