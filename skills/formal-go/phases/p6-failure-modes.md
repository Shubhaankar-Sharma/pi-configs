# Phase 6: Identify the Failure Modes

### Operations in loops (reconcile, retry, watch)
- **Idempotent?** Calling twice with same input = same result.
- **Level-triggered?** Reacts to current state, not transitions.
- **Assumes it saw every event?** It won't. Must converge from ANY state.

### Multi-step operations (workflows, migrations)
- **Crash between step N and N+1?** Next restart must resume without re-doing N.
- **Cancel cleanup?** Every side effect reversible or harmless on abort.

### Cached/stale state
- **Cache is wrong?** Must degrade safely (error), not silently act on stale data.

### Cross-node coordination
- **Lock expires mid-operation?** Must verify lock still held before mutating.
- **Both sides think they're leader?** Fencing must be mechanical, not logical.
- **Positions/versions compared correctly?** Typed comparison, not string.
