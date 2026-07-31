# Phase 7: Write Properties, Not Examples

Use `pgregory.net/rapid`.

```go
rapid.Check(t, func(t *rapid.T) {
    state := generateRandomValidState(t)
    ops := generateRandomOperationSequence(t)
    for i, op := range ops {
        _ = state.Apply(op)
        require.NoError(t, state.CheckInvariants(),
            "invariant violated after op %d: %s", i, op)
    }
})
```

Crash-recovery property:
```go
for _, crashAt := range allPhases {
    wf := setupWorkflow()
    wf.RunUntil(crashAt)
    recovered := recoverFromPersistedState(wf.PersistedState())
    require.NoError(t, recovered.Run())
    require.NoError(t, recovered.CheckInvariants())
}
```
