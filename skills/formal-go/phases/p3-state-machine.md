# Phase 3: Discover the State Machine

Ask: "What are the possible states?" Then: "Which transitions are legal?" Then: "What guards must be true?"

```go
var transitions = map[State]map[State]GuardFunc{ ... }

func (e *Entity) Transition(next State) error {
    guards, ok := transitions[e.state]
    if !ok { return fmt.Errorf("terminal state: %v", e.state) }
    guard, ok := guards[next]
    if !ok { return fmt.Errorf("illegal: %v -> %v", e.state, next) }
    if err := guard(e); err != nil {
        return fmt.Errorf("%v -> %v blocked: %w", e.state, next, err)
    }
    e.state = next
    return nil
}
```

The transition map IS the spec.
