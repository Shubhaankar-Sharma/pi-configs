# Phase 1: Separate System from Environment

Draw the boundary between what the system *does* (protocol, business logic, state transitions) and what it *talks to* (network, storage, caches, clocks).

**The system** is pure logic: given state + input → output + new state. No I/O.
**The environment** is everything it interacts with. Each dependency gets a narrow interface:

```go
type Resource interface {
    Read(ctx context.Context, key Key) (Value, error)
    Write(ctx context.Context, key Key, val Value) error
    PreCommit(ctx context.Context) error
    Commit(ctx context.Context) error
    Abort(ctx context.Context)
}
```

**Heuristic:** If you see `http.Get` or `sql.Query` inside a state transition function, the boundary is violated. Extract it behind a Resource interface.
