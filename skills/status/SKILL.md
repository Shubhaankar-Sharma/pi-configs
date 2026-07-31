---
name: status
description: "Generate a point-in-time status report for an epic. Reads the tracking issue, cross-references with PRs and recent activity, and produces a concise summary. Use for standups, stakeholder updates, or orienting yourself after a break."
user-invocable: true
allowed-tools: Read, Bash, Grep, Glob
arg-description: "Issue number (required). Example: /status 1866"
---

# Status: Epic Status Report

Reads an epic tracking issue and produces a concise, honest status report. Cross-references with actual PRs and git activity to avoid stale information.

## When to use

- Before a standup or sync meeting
- When returning to an epic after a break
- When someone asks "where are we on X?"
- When you want to check if the epic issue is stale

---

## Steps

### 1. Read the epic issue

```bash
gh issue view <number> --json body,title,comments,createdAt,updatedAt
```

Parse the epic structure: goal, what we know, open questions, work breakdown, decision log.

### 2. Cross-reference with reality

Check for PRs linked to or mentioning this epic:

```bash
gh pr list --search "<issue-number>" --state all --json number,title,state,mergedAt,url
```

Check recent comments for update timestamps:

```bash
gh api repos/{owner}/{repo}/issues/{number}/comments --jq '.[].created_at' | tail -5
```

Flag any discrepancies:
- PRs that merged but aren't reflected in the breakdown
- Items marked "In Progress" with no open PR
- No updates in over a week

### 3. Produce the report

Output the report directly to the user (do NOT post it to the issue). Format:

```
## <Epic Title> — Status (<date>)

**Goal:** <one-line goal from the issue>

**Progress:** <N done / M total items, or a more meaningful framing>

**Current:** <what's in progress right now, with PR link if any>
**Next:** <what's queued up next>

**Open questions:** <count, and list the most critical 1-2>

**Staleness check:**
- Last update: <date>
- <any discrepancies found>

**Key risk:** <the single biggest thing that could derail this, from open questions or the work itself>
```

### 4. Suggest actions if needed

If the report reveals problems, suggest concrete actions:

- "The epic hasn't been updated in 12 days. Run `/epic update <number>` to refresh it."
- "PR #1923 merged 3 days ago but isn't reflected in the breakdown."
- "There are 0 open questions — this might mean the epic needs a refresh to surface new unknowns."
- "The next item has no detail — it needs to be fleshed out before it's ready for `/pickup`."

---

## Anti-patterns

- **Posting the report to the issue** — Status reports are ephemeral. The epic issue is the living document; don't clutter it with snapshots.
- **Inventing progress** — If you can't tell what's happening from the issue and PRs, say so. "Status is unclear" is a valid and useful finding.
- **Ignoring staleness** — A stale epic is the most common failure mode. Always check when it was last updated.
