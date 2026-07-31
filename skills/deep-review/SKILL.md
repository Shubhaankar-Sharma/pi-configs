---
name: deep-review
description: Deep security and correctness review of a whole repo or large scope using codecrucible. Whole-repo LLM analysis, audit pass, SARIF output. Expensive and slow. Use consciously for security sweeps, pre-release audits, or "audit this package", not per-PR.
user-invocable: true
arg-description: "<path> (required). Optional: --model, --max-cost. Example: /deep-review src/pkg/pg/auth --max-cost 10"
---

# Deep Review

Run codecrucible over a scope. It packs the code, runs whole-scope LLM
analysis, then a precision-oriented audit pass, then dedupes findings.
Output is SARIF plus a human summary.

This is the heavy path. Per-PR review is `/pyramid-review`. Use this for
security sweeps and high-stakes audits.

## Steps

1. Check the scope size first. Dry run, no model calls:

   ```bash
   ~/.pi/agent/bin/codecrucible scan <path> --dry-run
   ```

   Report the estimated tokens and cost to the human. Get confirmation
   if the estimate is above $5.

2. Run the scan. Default model split: kimi-k3 for analysis, opus-5 for
   audit.

   ```bash
   ~/.pi/agent/bin/codecrucible scan <path> \
     --model fireworks/accounts/fireworks/models/kimi-k3 \
     --audit-model claude-opus-5 \
     --max-cost 25 \
     --output /tmp/deep-review.sarif
   ```

   If the provider flags do not match the configured providers, check
   `codecrucible scan --help` and adapt. Do not guess API keys.

3. Summarize the SARIF: findings by severity, with file:line. Post the
   summary. Keep the SARIF path for triage.

## Rules

- Always dry-run first. Cost is estimated before money is spent.
- Findings are candidates, not truth. Triage each one against the code
  before filing issues. The audit pass filters, but precision is not
  perfect.
- If a finding matters, convert it into a shaped brief and run the
  normal workflow on it.
