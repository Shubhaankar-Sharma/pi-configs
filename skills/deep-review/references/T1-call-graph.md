# T1: Call Graph Slice

Map the call graph of changed functions to understand blast radius, data flow, and boundary interactions.

For each changed function:

1. **Find callers** (fan-in): grep for the function name across the codebase.
2. **Find callees** (fan-out): read the function body, list every function/method it calls.
3. **Annotate edges** — what data crosses each call edge.
4. **Classify leaves** — what kind of boundary each leaf touches.
5. **Depth limit**: stop at 4 levels unless a semantic-carrying path continues further.

## Edge annotations

Label each call edge with the kind of data that flows across it. Common categories:

| Annotation | Meaning |
|---|---|
| `domain object` | Core domain types (AST nodes, IR fragments, model structs) |
| `user input` | Strings, identifiers, or values originating from user input |
| `plan/config` | Internal plans, routing decisions, configuration data |
| `runtime value` | Values computed at execution time (results, intermediate state) |
| `error` | Error types |
| `offset/index` | Column indices, position mappings, array offsets |

Adapt these to your codebase. The goal is to distinguish semantic-carrying edges (domain objects, user input) from plumbing (errors, indices).

## Boundary classification

| Boundary | Meaning |
|---|---|
| `external I/O` | Network calls, database queries, filesystem, gRPC |
| `parser boundary` | Parsing or serializing (text -> structured, structured -> text) |
| `type assertion` | `x.(*ConcreteType)`, `x.(Interface)` |
| `channel op` | `ch <-`, `<- ch`, select statements |
| `panic site` | Explicit panic(), or panic-based error flow |
| `error return` | Returns an error value |

## Warning indicators

Flag when:
- Fan-in > 5 on a function whose signature changed
- Type assertion has no error check and fan-in > 1
- External I/O has no timeout/context propagation
- Panic site reachable from a new code path without a recovery handler
- New code plugs into an existing pipeline (e.g., new algorithm variant, new processing stage) but the call graph only traces the new code — not how the surrounding unchanged pipeline produces inputs and consumes outputs. The unchanged code's constraints are where bugs hide.

## Assertion completeness check

**When a change widens a validation gate** (e.g., allowing a new type where only one type was accepted before), grep for ALL type assertions on the widened type across the file/package. Every bare type assertion (`x.(Type)`) is a potential runtime crash. Convert to checked form (`x, ok := y.(Type)`) with a clear error message.

## Presentation format

```
functionName() [fan-in: N, fan-out: M]
  ├─→ callee1(ArgType)              → boundary [fan-in: N] annotation
  │     ├─→ sub-callee(ArgType)     → boundary [fan-in: N]
  │     └─→ sub-callee(ArgType)     → boundary [fan-in: N] ⚠️
  └─→ callee2(ArgType)              → boundary [fan-in: N]
```

## Expected output

```
## T1: Call Graph Slice

buildIndexScan() [fan-in: 1, fan-out: 5]
  ├─→ newIndexScan(table, cols)        → constructor [fan-in: 3] domain object
  │     ├─→ resolveColumns(schema)     → internal [fan-in: 1] offset
  │     └─→ buildFilter(predicate)     → internal [fan-in: 1] domain object
  ├─→ op.Source().Plan()               → type assertion [fan-in: 12] plan/config ⚠️
  ├─→ buildLookupTable(rows)           → internal [fan-in: 1] runtime value
  │     └─→ Row.Get(idx)              → external I/O [fan-in: 34] runtime value ⚠️
  └─→ streamResults(ctx, callback)     → channel op [fan-in: 1] runtime value

⚠️ Row.Get(idx): memoizes on first call (writes to internal cache).
   Called from multiple goroutines during scan — concurrent write race.
   Fan-in 34 means many callers assume Get() is read-only.

⚠️ op.Source().Plan(): bare type assertion. If a different source type is
   provided (e.g., subquery), this panics. Caller checks source type but
   only at top level — nested cases uncovered.

### Pipeline context (unchanged code)
buildPlan() → addFilter() → pushes filter columns to child scan
IndexScan plugs in here: must handle pushed columns during scan setup.
Constraint from unchanged code: addFilter assumes the scan can accept
delegated column requests. IndexScan must implement this contract.
```
