# T4: Invariant Analysis

Identify invariants from surrounding unchanged code and verify the change preserves them.

1. **Read CLAUDE.md / AGENTS.md** for every changed package — these contain documented invariants
2. **Read surrounding unchanged code** — identify structural invariants
3. **Check preservation** — does the change maintain each invariant?

## Finding documented invariants

Check these locations for every changed package:
- `CLAUDE.md` or `AGENTS.md` in the package directory
- `CLAUDE.md` or `AGENTS.md` in parent directories
- Interface contracts defined in the package's main types
- Comments on exported functions that describe pre/post conditions

Extract specific, testable invariants — not vague descriptions. Good: "every callback must receive a terminal message as its last invocation." Bad: "callbacks should be used correctly."

## Finding structural invariants

Read the unchanged code surrounding the change and identify patterns that are maintained consistently:
- Every error return preceded by a specific cleanup call
- All implementations of interface X follow pattern Y
- Type A never appears above type B in the tree
- Generated code follows specific conventions (e.g., Clone methods are never hand-written)

## Finding implicit assumptions

The dangerous ones — things that are true but never checked:
- Unchecked type assertions that work because "the builder only creates X in context Y"
- Length assumptions: slice index without bounds check because "earlier phase guarantees N elements"
- Nil safety: pointer dereference without nil check because "constructor always sets this field"

## Presentation format

```
INVARIANT ANALYSIS:

1. [PRESERVED] invariant name
   Evidence: [code reference showing invariant is maintained]

2. [BROKEN] invariant name
   [Description of how the change breaks it]
   Severity: P0/P1/P2

3. [IMPLICIT] assumption description
   Relies on: [what makes this true today]
   Risk: LOW/MEDIUM/HIGH
```

## Expected output

```
## T4: Invariant Analysis

INVARIANT ANALYSIS:

1. [PRESERVED] Stream contract: terminal message in last callback invocation
   Evidence: MergeJoin.Execute() follows same callback pattern as NestedLoop (line 156).
   Last call is callback(finalResult, 0) with terminal flag set.

2. [PRESERVED] Single-output collapsing: multi-input collapsed to stream 0
   Evidence: MergeJoin collapses two input streams (left build, right probe)
   into a single output stream on ID 0 (line 178). Same as NestedLoop.

3. [BROKEN] Column mapping contract
   The change adds a cross-side expression column at index 4 with mapping value 0,
   but mj.columns only has 4 entries (indices 0-3). OutputColumns() returns 5
   while Columns() returns 4 — schema builder uses Columns(), causing
   "column index 4 out of range" at execution time.
   Severity: P0 — index-out-of-range panic

4. [BROKEN] Clone generation for embedded structs
   sharedColumns is a value-type embedded struct. Clone generator uses
   pointer-prefix check for nil guards, which skips interface types.
   Interface fields need nil guards regardless of pointer status.
   Severity: P0 — nil pointer dereference when cloning with nil interface field

5. [IMPLICIT] Type assertion safety: op.Source().(*Route)
   Relies on: rule condition checks source type before entering MergeJoin path
   Risk: LOW — pattern consistent with all other rules
   Verified: grep shows rule_merge_join.go:42 has type guard
```
