---
name: prove-findings
description: Adversarially audit suspected code-review or investigation findings before they become review comments, severities, issues, or architecture. Use when a review produces many possible defects, when claims depend on PostgreSQL or another external system's semantics, when source reachability may be mistaken for a demonstrated bug, or when the user explicitly asks to prove, falsify, de-slop, or evidence-gate findings.
---

# Prove Findings

Treat every input finding as a hypothesis, regardless of who reported it or how confidently it was phrased. Separate broad exploration from narrow publication: retain real defects while preventing plausible hazards from becoming asserted facts.

Do not modify production code while running this skill unless the user separately asks for a fix. Do not post reviews, edit issues, or make other external writes unless the user authorizes them.

This is a bounded audit, not a second unlimited review. Classify from the evidence packet already available. A missing gate is a valid result. Do not launch broad exploration merely to fill every gap. Run at most one new targeted experiment per claim unless the user asks for deeper investigation.

## Evidence standard

Require all applicable gates before calling a finding confirmed. Several weak facts do not add up to one strong fact.

1. **Precise claim**: State one falsifiable outcome, not a theme or design concern.
2. **Supported reachability**: Trace an accepted input from its entry point to the alleged behavior using source at an exact revision.
3. **Observed failure**: Reproduce the outcome deterministically on that revision. Record the command, run count, and actual result.
4. **Semantic authority**: Identify the explicit contract or invariant that the result violates.
5. **Falsification**: Attempt to explain the result as legal behavior, a harness artifact, an unreachable path, or an out-of-scope concern.

A data race, crash, deadlock, memory corruption, or resource-safety failure does not need an external compatibility contract. It still needs supported reachability and reproducible evidence, such as a race-detector failure or deterministic deadlock test.

## Keep evidence types distinct

Always label the strongest test level actually reached:

- static source trace;
- focused unit test;
- controlled component/runtime test;
- executor/integration test;
- client-visible end-to-end test;
- production observation.

Never describe one level as another. A controlled component test can confirm a component invariant while leaving production-path reachability open.

Use this authority order for external semantics:

1. normative specification or explicit official documentation;
2. authoritative conformance tests;
3. upstream source code;
4. a local oracle run against a named version and configuration;
5. memory, intuition, or training knowledge.

Upstream source and oracle runs prove behavior of a particular implementation. They do not prove that behavior is guaranteed. If official documentation calls behavior undefined, unspecified, implementation-dependent, or deliberately unconstrained, do not report a compatibility defect merely because the target chooses another legal outcome. Document the difference only if useful.

## Workflow

### 1. Freeze scope

Record:

- the exact target revision and comparison revision;
- the issue, PR, or invariant being evaluated;
- supported entry points and inputs;
- accepted out-of-scope areas;
- the external version used as an oracle, if any.

Do not let a related bug silently become part of the current issue. Mark it `OUT OF SCOPE` and propose a separate issue only if independently proven.

### 2. Normalize the claims

Split compound allegations into atomic rows. Rewrite “the classifier is incomplete and can corrupt session state” into separate claims about a specific carrier, reachable input, runtime result, and violated contract.

Create this ledger before further investigation:

| ID | Falsifiable claim | Scope invariant | Entry and source trace | Runtime evidence | Contract authority | Falsification result | Status | Missing evidence |
|---|---|---|---|---|---|---|---|---|

Use `UNKNOWN` rather than filling gaps with inference.

Complete an initial ledger from supplied evidence before reading more source or running tools. Only gather additional evidence when one specific check can change a row's status.

### 3. Prove reachability

Trace from a supported external or planner entry point. Cite file and line for every transition that matters. Verify feature flags, validators, lowering rules, runtime dispatch, and concurrency topology.

Do not promote these to runtime findings:

- a suspicious helper with no supported caller;
- a physical plan shape that accepted SQL cannot produce;
- a hidden effect that validation rejects;
- a concurrent callback whose parent already serializes it;
- a source-level window with no observable failing history.

Source-confirmed overlap is a hazard until it produces a forbidden outcome.

### 4. Run the smallest representative experiment

Write or run a failing-first test on the exact target revision. Prefer deterministic scheduling seams to timing loops. Verify that the seam only controls a naturally reachable ordering. It must not manufacture a state the real path cannot enter.

Record the unfiltered command, exit status, run count, expected result, and actual result. Compilation and a green race test are not semantic proof. A mocked test proves only the boundary represented by the mock.

For concurrency claims, enumerate every legal serial history. Report non-linearizability only when the complete observable result is impossible under all of them. Do not demand a particular order when the contract permits several.

### 5. Establish the contract

Quote or closely paraphrase the narrow authoritative rule and link it. Search for caveats on evaluation order, volatility, invalid input, implementation freedom, transaction boundaries, and version differences.

Distinguish:

- “PostgreSQL guarantees this”;
- “PostgreSQL 18.4 happened to do this in one oracle run”;
- “PostgreSQL source currently implements this”;
- “Neki independently promises this invariant.”

If no contract forbids the observed result, use `UNDEFINED/PERMITTED DIFFERENCE`, not a severity.

### 6. Try to kill the claim

Act as a hostile reviewer of each surviving row. Check:

- alternative branches and early returns;
- validation or lowering that blocks the input;
- serialization above or below the inspected node;
- cleanup and restoration paths;
- test-harness artifacts and mocks;
- another legal ordering or state transition;
- specification caveats;
- whether the outcome concerns a different issue invariant.

When independent agents are available and severity warrants it, give one falsifier the raw diff or source, exact alleged invariant, and test output. Timebox it to the supplied evidence unless one named missing check is decisive. Do not give it the previous review's persuasive narrative, severity, or proposed fix. Agreement inherited from the same framing is not independent corroboration.

### 7. Assign status before severity

Use exactly one status:

- `CONFIRMED (<test level>)`: supported reachability, repeatable forbidden outcome, and explicit violated contract.
- `ENGINEERING BUG (<test level>)`: supported, repeatable race, crash, deadlock, or corruption independent of external semantics.
- `CONTRACT GAP; EXECUTION PENDING`: static acceptance or rejection directly conflicts with an explicit contract, but full execution is not yet demonstrated.
- `HYPOTHESIS`: plausible mechanism with missing reachability, outcome, or contract evidence.
- `UNDEFINED/PERMITTED DIFFERENCE`: different behavior is allowed by the available contract.
- `DISPROVEN/RETRACTED`: evidence falsifies the claim or an earlier assertion was too strong.
- `OUT OF SCOPE`: independently interesting but unrelated to the current invariant.

Assign review severity only to `CONFIRMED` and `ENGINEERING BUG`. For `CONTRACT GAP`, describe the exact test gap instead of claiming production impact. Confidence percentages never substitute for a missing gate.

### 8. Publish narrowly

Return four sections:

1. **Confirmed findings**: severity-ranked, with file:line, reproduction, contract, and test level.
2. **Contract gaps**: explicit mismatches whose execution proof is incomplete.
3. **Rejected or unproven claims**: concise reason each was downgraded.
4. **Next smallest experiments**: only tests that can change a claim's status.

Do not recommend a broad architecture from a collection of hypotheses. Select design only after a representative failing test establishes the required boundary.

If updating an issue or review, include only findings belonging to its invariant. Retract stale claims in place and split unrelated confirmed defects rather than preserving them for historical completeness.

## Using with code review

Run the normal review first. Then explicitly invoke `$prove-findings` on its proposed findings before posting them. This skill audits the findings. It does not repeat the whole review or search for an unlimited new set of hazards.

Useful prompts:

- `Use $prove-findings on every HIGH and MEDIUM finding from this review before posting anything.`
- `Use $prove-findings to separate confirmed defects from source-level risks in these findings.`
- `Use $prove-findings on this PostgreSQL compatibility claim and tell me what is guaranteed versus merely observed.`

Stop when every input claim has a status and every confirmed finding has a reproducible evidence chain.
