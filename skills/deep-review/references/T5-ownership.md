# T5: Ownership and Responsibility Analysis

Detect when a change crosses architectural boundaries, shifts responsibilities, or leaks abstractions.

## How to map your architecture

Before analyzing ownership, establish the layer structure of the codebase:

1. **Read the project's CLAUDE.md / AGENTS.md** — it may document the architectural layers
2. **Infer from package structure** — most projects have a clear top-to-bottom dependency direction (API -> service -> repository -> database, or similar)
3. **Check import patterns** — which packages import which? This reveals the actual dependency graph

Key questions:
- What is the allowed dependency direction? (Usually top -> bottom)
- Which packages are cross-cutting (imported by any layer)?
- Where are the layer boundaries?

## What to check

- **Layer violations**: imports or references that violate the established dependency direction
- **Responsibility shifts**: logic that moved between layers — e.g., a planning decision that moved into the execution layer, or business logic that leaked into the transport layer
- **Abstraction leaks**: internal details exposed through errors, interfaces, or return types — e.g., an internal column count mismatch that becomes visible to callers

## Expected output

```
## T5: Ownership and Responsibility Analysis

### Layer map of changes
  Service layer: MergeJoin strategy, sharedColumns refactor
  Builder layer: buildMergeJoin()
  Execution layer: merge_join.go (new executor)

### Dependency check
  ✓ Execution does not import Service
  ✓ Builder imports Execution (allowed: top -> bottom)
  ✓ Service does not import Execution

### Responsibility analysis

1. [SHIFT] Offset resolution moved from builder to executor
   Before: builder resolves all column offsets, executor just runs
   After: MergeJoin executor resolves cross-side expression offsets at runtime
   ⚠️ This shifts a build-time responsibility into the execution layer.
   The executor now needs to understand column semantics, not just execute.
   Risk: MEDIUM — breaks the clean builder/executor separation.
   Other executors don't resolve offsets at runtime.

2. [OK] sharedColumns shared between NestedLoop and MergeJoin
   Both are in the Service layer. No cross-layer sharing.

3. [LEAK] Executor exposes internal column count mismatch
   When the builder wraps MergeJoin in a Projection, the Projection's
   OutputColumns() count differs from MergeJoin.Columns(). The schema
   builder calls Columns() — gets stale count.
   This is an abstraction leak: the executor exposes build-phase state
   that should have been resolved before execution.
```
