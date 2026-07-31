# T3: Diff-Structural Analysis

Catalog what changed structurally — signatures, control flow, types — independent of behavior.

## Signature delta

```
SIGNATURE CHANGES:
  [+] newFunction(ctx *Context, op *Aggregator) (Result, error)
  [~] existingFunction: added parameter `opts FilterOptions`
  [-] removedFunction(ctx, node) — was called by: X, Y, Z
  [~] MyStruct: added field `Mapping OutputMapping`
```

## Control flow delta

```
CONTROL FLOW CHANGES:
  functionName():
    [+] added if-branch at line N: handles case where X is nil
    [~] switch: added case for NewType
    [-] removed early return at line M: now falls through to ...
```

## Type flow delta

For each new or changed type, trace its lifecycle:

```
TYPE FLOW: NewStructType
  Constructed: functionA() at pkg/foo/bar.go:123
  Passed to: functionB() as parameter, stored in OtherStruct.Field
  Asserted: type-asserted in functionC() from interface Handler
  Consumed: fields read in functionD(), used to build output
  ⚠️ NOT consumed: debug.go — will show "unknown type" for debug output
```

## What to look for

- **Signature changes with high fan-in** — every caller must be updated
- **Test data consistency** — When test fixtures include expected outputs (JSON plans, snapshots, golden files), compare key metric values between old and new expected outputs for the same input. An algorithm change (e.g., switching strategies) should NOT change output metrics like row counts or result sizes — only internal costs differ. Flag any output metric change > 10x as a potential model/logic bug.
- **New branches without new tests** — potential coverage gap
- **Removed early returns** — may change error behavior for callers
- **New type assertions without ok checks** — potential panics
- **Type created but not consumed everywhere** — missing integration

## Expected output

```
## T3: Diff-Structural Analysis

### Signature delta

SIGNATURE CHANGES:
  [+] MergeJoin struct {Left, Right Source; keyCols []int; index map[uint64][]Row}
  [+] buildMergeJoin(ctx, op) (*MergeJoin, error)
  [~] Join struct: added embedded field `sharedColumns`
  [~] resolveOffsets(): return type changed from `error` to `(Node, error)`
  [-] Join.AddColumn() — replaced by sharedColumns.AddColumn()

### Control flow delta

CONTROL FLOW CHANGES:
  resolveOffsets():
    [+] added if-branch at line 342: checks node type == *MergeJoin
    [+] MergeJoin case returns Projection wrapping the join when cross-side exprs exist
    ⚠️ NestedLoop case unchanged — no Projection wrapping. Asymmetric handling.

  buildPlan():
    [+] added switch case for *MergeJoin at line 87
    [~] existing *Join case unchanged

### Type flow delta

TYPE FLOW: sharedColumns
  Constructed: embedded in Join and MergeJoin (zero value on struct init)
  Cloned: sharedColumns.Clone() — clones columns slice and side mapping
  Consumed: AddColumn, FindColumn, CoerceColumn, addColToSide
  ⚠️ Clone generator: sharedColumns is a value type, not a pointer.
     Clone generator must skip nil check for embedded value types.

### Test data analysis

TEST DATA:
  input: "SELECT * FROM users u JOIN orders o ON u.id = o.user_id WHERE u.status = 'active'"
  old fixture (NestedLoop):  OutputRows: 10,000   Cost: 45,000
  new fixture (MergeJoin):   OutputRows: 50,000,000   Cost: 32,000
  ⚠️ P0: OutputRows changed 5000x. Algorithm change must not affect
  output row estimates — only cost should differ. Likely model bug.
```
