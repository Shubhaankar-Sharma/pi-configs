# Phase 8: Reviewing AI-Generated Code

In priority order. Stop and fix before continuing.

1. **System separated from environment?** Protocol logic calling I/O = boundary violation.
2. **Atomicity boundaries explicit?** All-or-nothing with rollback.
3. **Implicit state machine?** Status strings, phase booleans = missing explicit machine.
4. **Invariants written and enforced?** Must be code, not comments.
5. **Idempotent?** Anything in a loop. Call it twice mentally.
6. **Crash story?** Process dies mid-function. Can next run recover?
7. **What's stale?** Any data from cache/watch/remote may be stale.
8. **All choices safe?** Non-deterministic paths must all preserve invariants.
9. **Would a wrong implementation pass these tests?** If all example-based, add properties.
