# Phase 4: Name the Invariants

Invariants are predicates true in EVERY reachable state.

Common shapes:
- **Uniqueness**: exactly one X in a scope
- **Conservation**: quantity that must not change
- **Ordering**: A before B, never after
- **Mutual exclusion**: X and Y never both true
- **Consistency**: two representations agree
- **Boundedness**: value stays within range

```go
func (e *Entity) CheckInvariants() error {
    var errs []string
    if violatesUniqueness(e) { errs = append(errs, "...") }
    if violatesConservation(e) { errs = append(errs, "...") }
    return combineErrors(errs)
}

// Mutation gateway -- no mutations outside Apply
func (e *Entity) Apply(op func(*Entity) error) error {
    if err := op(e); err != nil { return err }
    return e.CheckInvariants()
}
```
