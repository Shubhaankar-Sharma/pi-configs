# T6: Failure Mode Enumeration

Systematically enumerate how the changed code can fail at runtime.

Check these categories:

- **Error path completeness**: for every new error-returning code path, verify all callers handle or propagate the error
- **Nil/zero value analysis**: for every new pointer, slice, map, or interface — when can it be nil? Where is it dereferenced?
- **Partial failure**: for multi-step operations (especially streaming or pipelines), what happens if step N fails mid-way?
- **Resource leaks**: new goroutines, connections, file handles — is cleanup guaranteed on all paths?

## Expected output

```
## T6: Failure Mode Enumeration

### Error path completeness

1. buildMergeJoin() returns error
   Callers: buildPlan() switch case at line 89
   ✓ Error propagated: `return nil, err`

2. MergeJoin.Execute() — left stream error during build phase
   ✓ Error returned immediately, no partial index leaked

3. MergeJoin.Execute() — right stream error during probe phase
   ✓ Error returned immediately
   ⚠️ But: left rows already consumed and stored in sorted index.
   Index is not freed on error — held until GC.
   Risk: LOW — transient memory spike on error, not a persistent leak.

### Nil/zero value analysis

4. sortedIndex map[uint64][]Row
   Initialized: buildPhase() at line 134 (`make(map[uint64][]Row)`)
   Dereferenced: probePhase() at line 167 (`bucket := sortedIndex[hash]`)
   ⚠️ If buildPhase is skipped (0 left rows), sortedIndex is still initialized
   (empty map, not nil). Safe — map lookup on empty map returns zero value.

5. Row.values []any (internal memoization cache)
   ⚠️ P0: Initialized lazily on first Get() call. Multiple goroutines
   call Get() during probe phase (one per right stream row).
   Concurrent writes to the same slice — data race.
   Fix: eager-initialize during build phase (single-threaded).

### Partial failure

6. Build phase completes, probe phase panics
   Recovery handler at boundary catches expected error types.
   ✓ Panic converted to error, propagated to caller.
   Index remains in memory until GC — acceptable.

### Resource leaks

7. No new goroutines created by MergeJoin itself.
   Left and right streams are provided by callers (existing executors).
   ✓ No new resource leak vectors.
```
