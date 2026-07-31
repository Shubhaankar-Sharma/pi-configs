# Phase 2: Find the Atomicity Boundaries

Ask: "If another goroutine/process/node observes the world between step A and step B, does something break?" If yes, A and B must be in the same critical section.

Each critical section is:
1. A unit of rollback — if any step fails, ALL are undone
2. A unit of serialization — no interleaving on the same state
3. A unit of crash recovery — crash mid-section = section never happened

```go
func (s *System) HandleRequest(iface ResourceSet) error {
    msg, err := iface.Read(networkResource, selfID)
    if err != nil { return err }
    // ... pure protocol logic ...
    if err := iface.Write(networkResource, destID, response); err != nil { return err }
    if err := iface.PreCommit(); err != nil {
        iface.Abort()
        return err
    }
    iface.Commit()
    return nil
}
```

**Heuristic:** Two writes to different resources with no atomicity story (2PC, saga, or "best-effort") = bug waiting for a crash.
