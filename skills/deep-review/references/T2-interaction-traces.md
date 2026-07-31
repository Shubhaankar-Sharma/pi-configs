# T2: Interaction Flow Traces

Step through concrete scenarios to verify the change behaves correctly at runtime.

For each significant changed code path, trace at least:
1. **Semantic equivalence** — does this function still produce identical results (ordering, NULLs, types, edge cases) before and after the change?
2. **Unknown/unexpected input** — what happens when the code encounters a type, state, or value it doesn't recognize? It must error.
3. **Happy path** — normal execution
4. **Error path** — callee returns error or panics
5. **Concurrency** (if applicable) — multiple goroutines, callback ordering

For each trace, walk through the code line by line:
- At each decision point (if/switch/for), state which branch is taken and why
- Track mutations to shared state
- State pre-conditions and post-conditions

## Delegation vs resolution check

**When a changed function uses an interface method that delegates to a child**, verify the *data semantics* match the parent's resolved output — especially types (which may be coerced) and names (which may differ between branches). A common bug: the delegated method returns the child's raw types, not the parent's resolved/coerced types.

## What to look for

- **State mutation ordering**: step 3 mutates X, step 5 reads X — is the dependency obvious?
- **Untaken branches**: branches NOT taken by any trace may indicate dead code or missing test coverage
- **Implicit pre-conditions**: things true "because earlier code guaranteed it" but never checked

## Presentation format

```
Trace: [scenario name]
  1. functionA(input)
     PRE: [what must be true]
     → takes branch: [condition] = [value]
     → skips branch: [condition] (would be [value] if ...)
  2. functionB(derived)
     MUTATES: [what shared state changes]
     PRE: [what must be true]
     POST: [what is now true]
  3. functionC(result)
     RETURNS: [value or error]
     POST: [final state]
```

## Expected output

```
## T2: Interaction Flow Traces

### Trace: Merge join with NULL key on left side

  1. buildPhase(leftRows)
     PRE: leftRows is a sorted slice from left input
     → iterates each row, calls extractKey(row, keyCols)
     → extractKey calls row.Get(keyCol) for each key column
     → row.Get(2) returns NULL
     MUTATES: extractKey returns zero-value key for NULLs
     POST: NULL-keyed row stored at position 0 in sorted index

  2. mergePhase(rightStream, callback)
     PRE: sorted index populated, right stream not yet started
     → for each right row, calls extractKey(row, keyCols)
     → rightRow.Get(1) returns 42 (non-NULL)
     → binary search for key=42 in sorted index
     → no match found
     → takes branch: no match, skips row
     POST: right row with key=42 dropped — correct, no matching left row

  3. mergePhase continued — right row with NULL key
     → rightRow.Get(1) returns NULL
     → binary search for key=NULL in sorted index
     → finds NULL-keyed left row at position 0
     → takes branch: match found, iterates matches
     ⚠️ SEMANTIC ISSUE: NULL = NULL should NOT match in standard join semantics.
     Merge join matches on key equality, but NULL ≠ NULL by definition.
     The nested-loop variant uses a predicate that evaluates NULL = NULL → NULL → no match.
     POST: Merge join returns a row that nested-loop would not — semantic divergence.

  FINDING: P0 — NULL key handling differs between merge join and nested-loop.
  Must skip NULL keys during build phase or add post-match NULL check.

### Trace: Error during right-side streaming

  1. buildPhase(leftRows) — completes successfully
  2. mergePhase(rightStream, callback)
     → rightStream returns error on 3rd row
     → takes branch: err != nil
     → returns error to caller
     POST: error propagated, no partial results emitted
     ✓ Correct — fail-fast on stream error
```
