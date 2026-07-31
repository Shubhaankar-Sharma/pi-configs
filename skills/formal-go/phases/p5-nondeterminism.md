# Phase 5: Map the Non-Determinism

Look for: `select` statements, retry logic, timeout-driven branching, order-dependent processing.

Each non-deterministic choice should be:
1. **Enumerable** — you can list the possible outcomes
2. **Safe under all outcomes** — invariants hold regardless of which path is taken
3. **Testable** — property tests explore random choices, not just the happy path
