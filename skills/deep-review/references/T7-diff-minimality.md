# T7: Diff Minimality

Assess whether the changeset is the right shape.

- **Necessity**: for each hunk, articulate why it's needed. If you can't, flag it.
- **Completeness**: given the stated purpose, what's missing?
- **Coherence**: do all changes belong in one changeset, or are multiple logical changes tangled?

## Expected output

```
## T7: Diff Minimality

### Necessity

1. merge_join.go (new file, 187 lines) — NECESSARY: new executor
2. shared_columns.go (new file, 83 lines) — NECESSARY: shared struct extracted
   from duplicated code in NestedLoop and MergeJoin
3. nested_loop.go (-83 lines) — NECESSARY: removed code moved to shared_columns.go
4. rule_merge_join.go (new file, 45 lines) — NECESSARY: selection rule for
   choosing merge join
5. clone_gen.go (+12 lines) — NECESSARY: generated Clone() for new types
6. debug.go (+3 lines) — NECESSARY: debug/explain support for new type

⚠️ 7. projection.go (+8 lines) — QUESTIONABLE: modifies resolveOffsets return
   type for all node types, but only MergeJoin needs the Projection wrapper.
   Could this be scoped to MergeJoin's resolveOffsets only?

### Completeness

- ✓ Executor + operator + rule + debug support
- ✓ Clone generation updated
- ⚠️ MISSING: no benchmark comparing MergeJoin vs NestedLoop performance.
  The plan stated "benchmark before merge" but no benchmark file in diff.
- ⚠️ MISSING: no test for NULL key handling in merge join.
  Plan mentions NULL semantics as a constraint but no test covers it.

### Coherence

Two logical changes tangled:
1. MergeJoin implementation (executor + operator + rule)
2. sharedColumns refactor (extracting shared struct from NestedLoop)

The refactor (#2) is a prerequisite for #1 but could have been a separate
commit for cleaner bisection. Not blocking, but noted for future PR splits.

VERDICT: Mostly minimal. Flag the missing benchmark and NULL test as P1.
```
