/**
 * Factory tools. The orchestrator LLM calls these to register identity
 * rows, append events, and read derived state. Every tool is a thin
 * wrapper over Store. All text results are JSON unless noted.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { StringEnum } from "@earendil-works/pi-ai";
import { entityId, Store, type PlanStatus } from "./store.ts";
import { loadConfig } from "./config.ts";
import { defaultGh } from "./watcher.ts";
import { syncFromGitHub } from "./sync.ts";
import { pickExecutor, type BackendChoice } from "./executor.ts";
import { CursorExecutor } from "./cursor.ts";
import { cancelFactoryRun } from "./runwatch.ts";
import { runSweep } from "./commands.ts";
import { setFactoryEnabled } from "./enable.ts";
import { factoryBranch } from "./prompt.ts";
import type { WorkerTask } from "./tasks.ts";

function ok(data: unknown): { content: Array<{ type: "text"; text: string }>; details: unknown } {
  const text = typeof data === "string" ? data : JSON.stringify(data, null, 2);
  return { content: [{ type: "text", text }], details: data };
}

/** Resolves a stream name to its id. Throws when the stream is unknown. */
function streamId(store: Store, name: string | undefined): number | null {
  if (!name) return null;
  const stream = store.getStream(name);
  if (!stream) throw new Error(`unknown stream: ${name}`);
  return stream.id;
}

export function registerTools(pi: ExtensionAPI, store: Store): void {
  pi.registerTool({
    name: "factory_register",
    label: "Factory Register",
    description:
      "Upserts a factory identity row (stream, issue, pr, or plan) and appends a registered event. " +
      "Streams are keyed by name, issues and PRs by number, plans by issue number.",
    promptSnippet: "Register a factory stream, issue, PR, or plan",
    promptGuidelines: [
      "Use factory_register before logging events for an entity the factory has not seen.",
    ],
    parameters: Type.Object({
      kind: StringEnum(["stream", "issue", "pr", "plan"] as const),
      name: Type.Optional(Type.String({ description: "Stream name (kind=stream)" })),
      worktree: Type.Optional(Type.String()),
      stack_root: Type.Optional(Type.String()),
      number: Type.Optional(Type.Integer({ description: "Issue or PR number" })),
      stream: Type.Optional(Type.String({ description: "Stream name to link" })),
      title: Type.Optional(Type.String()),
      severity: Type.Optional(Type.String()),
      issue_number: Type.Optional(Type.Integer({ description: "Linked issue (kind=pr or plan)" })),
      branch: Type.Optional(Type.String()),
      head_oid: Type.Optional(Type.String()),
      draft: Type.Optional(Type.Boolean()),
      path: Type.Optional(Type.String({ description: "Plan file path (kind=plan)" })),
      status: Type.Optional(StringEnum(["draft", "in_review", "approved", "on_line", "retired"] as const)),
    }),
    async execute(_id, params) {
      switch (params.kind) {
        case "stream": {
          if (!params.name) throw new Error("factory_register: stream requires name");
          const stream = store.upsertStream({
            name: params.name,
            worktree: params.worktree,
            stackRoot: params.stack_root,
          });
          store.appendEvent({
            entityKind: "stream",
            entityId: entityId("stream", stream.name),
            kind: "registered",
            payload: { worktree: stream.worktree, stackRoot: stream.stack_root },
          });
          return ok({ stream });
        }
        case "issue": {
          if (params.number === undefined) throw new Error("factory_register: issue requires number");
          store.upsertIssue({
            number: params.number,
            streamId: streamId(store, params.stream) ?? undefined,
            title: params.title,
            severity: params.severity,
          });
          store.appendEvent({
            entityKind: "issue",
            entityId: entityId("issue", params.number),
            kind: "registered",
            payload: { title: params.title, severity: params.severity, stream: params.stream },
          });
          return ok({ issue: store.getIssue(params.number) });
        }
        case "pr": {
          if (params.number === undefined) throw new Error("factory_register: pr requires number");
          store.upsertPr({
            number: params.number,
            issueNumber: params.issue_number,
            streamId: streamId(store, params.stream),
            branch: params.branch,
            headOid: params.head_oid,
            draft: params.draft,
          });
          store.appendEvent({
            entityKind: "pr",
            entityId: entityId("pr", params.number),
            kind: "registered",
            payload: { branch: params.branch, issueNumber: params.issue_number, stream: params.stream },
          });
          return ok({ pr: store.getPr(params.number) });
        }
        case "plan": {
          if (params.issue_number === undefined)
            throw new Error("factory_register: plan requires issue_number");
          store.applyPlanAction({
            issueNumber: params.issue_number,
            path: params.path,
            action: "draft",
          });
          if (params.status && params.status !== "draft") {
            store.db
              .prepare("UPDATE plans SET status = ? WHERE issue_number = ?")
              .run(params.status as PlanStatus, params.issue_number);
          }
          return ok({ plan: store.getPlan(params.issue_number) });
        }
        default:
          throw new Error(`factory_register: unknown kind`);
      }
    },
  });

  pi.registerTool({
    name: "factory_log",
    label: "Factory Log",
    description:
      "Appends one event to the factory event log. Events are the source of truth. " +
      "entity_id is '<kind>:<id>', for example 'pr:123' or 'issue:4077'.",
    promptSnippet: "Append a factory event (reported, verified, steered, note, ...)",
    promptGuidelines: [
      "Use factory_log to record every report, verification, and steer so /factory why can explain the run.",
    ],
    parameters: Type.Object({
      entity_kind: StringEnum(["stream", "issue", "pr", "plan"] as const),
      entity_id: Type.String({ description: "Entity id, for example 'pr:123'" }),
      kind: Type.String({ description: "Event kind, for example reported | verified | steered" }),
      summary: Type.String(),
      evidence_path: Type.Optional(Type.String()),
      run_id: Type.Optional(Type.String()),
      actor: Type.Optional(Type.String()),
    }),
    async execute(_id, params) {
      const id = store.appendEvent({
        entityKind: params.entity_kind,
        entityId: params.entity_id,
        kind: params.kind,
        actor: params.actor,
        runId: params.run_id,
        payload: { summary: params.summary, evidencePath: params.evidence_path },
      });
      return ok({ eventId: id });
    },
  });

  pi.registerTool({
    name: "factory_status",
    label: "Factory Status",
    description:
      "Returns factory state as JSON: latest event per entity (v_status), " +
      "open problems (v_open_problems), and steer loop counts (v_loop_counts).",
    promptSnippet: "Read factory status, open problems, and loop counts",
    promptGuidelines: ["Use factory_status before dispatching to see open problems and loop counts."],
    parameters: Type.Object({}),
    async execute() {
      return ok({
        status: store.status(),
        openProblems: store.openProblems(),
        loopCounts: store.loopCounts(),
      });
    },
  });

  pi.registerTool({
    name: "factory_dispatch",
    label: "Factory Dispatch",
    description:
      "Dispatches a factory run. With a prompt, the call goes through the executor layer " +
      "(backend auto picks Cursor when CURSOR_API_KEY is set, else local) and the handle is " +
      "returned. Without a prompt it only records a dispatched event for a run the " +
      "orchestrator launched itself (run_id required).",
    promptSnippet: "Dispatch or record a factory run",
    promptGuidelines: ["Use factory_dispatch every time a worker subagent is launched."],
    parameters: Type.Object({
      issue_number: Type.Optional(Type.Integer()),
      pr_number: Type.Optional(Type.Integer()),
      role: Type.String({ description: "Worker role, for example worker | reviewer | verifier" }),
      run_id: Type.Optional(Type.String({ description: "Record-only path: the orchestrator's run id" })),
      model: Type.Optional(Type.String({ description: "Fallback model id for unknown roles" })),
      backend: Type.Optional(StringEnum(["auto", "cursor", "local"] as const)),
      branch: Type.Optional(
        Type.String({
          description:
            "Executor path: branch the run starts from. Defaults to factory/<issue>-<slug> off the default branch. Pass an explicit branch only to stack on another factory branch.",
        }),
      ),
      prompt: Type.Optional(Type.String({ description: "Executor path: the full run prompt" })),
    }),
    async execute(_id, params) {
      const entity =
        params.pr_number !== undefined
          ? { kind: "pr", id: entityId("pr", params.pr_number) }
          : params.issue_number !== undefined
            ? { kind: "issue", id: entityId("issue", params.issue_number) }
            : null;
      if (!entity) throw new Error("factory_dispatch: pass issue_number or pr_number");

      if (params.prompt !== undefined) {
        if (params.issue_number === undefined)
          throw new Error("factory_dispatch: the executor path requires issue_number");
        const branch = params.branch ?? factoryBranch(params.issue_number, store.getIssue(params.issue_number)?.title ?? "work");
        const task: WorkerTask = {
          issueNumber: params.issue_number,
          role: params.role,
          branch,
          prompt: params.prompt,
          model: params.model ?? "",
          skills: [],
        };
        const ex = pickExecutor(params.backend as BackendChoice | undefined);
        const handle = await ex.dispatch(task);
        const agentId = ex instanceof CursorExecutor ? ex.agentIdFor(handle.id) : undefined;
        const id = store.appendEvent({
          entityKind: entity.kind,
          entityId: entity.id,
          kind: "dispatched",
          runId: handle.id,
          payload: {
            backend: handle.backend,
            runId: handle.id,
            agentId,
            role: params.role,
            model: params.model,
          },
        });
        return ok({ eventId: id, handle });
      }

      if (!params.run_id) throw new Error("factory_dispatch: the record-only path requires run_id");
      const id = store.appendEvent({
        entityKind: entity.kind,
        entityId: entity.id,
        kind: "dispatched",
        runId: params.run_id,
        payload: { role: params.role, model: params.model },
      });
      return ok({ eventId: id });
    },
  });

  pi.registerTool({
    name: "factory_cancel",
    label: "Factory Cancel",
    description:
      "Cancels a dispatched run. Cursor runs are cancelled through the cloud API. " +
      "Local runs only get a note event; the orchestrator owns local process control.",
    promptSnippet: "Cancel a factory run",
    parameters: Type.Object({
      run_id: Type.String(),
    }),
    async execute(_id, params) {
      const outcome = await cancelFactoryRun(store, params.run_id);
      return ok(outcome);
    },
  });

  pi.registerTool({
    name: "factory_enable",
    label: "Factory Enable",
    description:
      "Turns the factory on or off. Off stops the watcher and run polls. " +
      "On records the toggle and syncs from GitHub immediately.",
    promptSnippet: "Turn the factory on or off",
    parameters: Type.Object({
      on: Type.Boolean(),
    }),
    async execute(_id, params) {
      const sync = await setFactoryEnabled(store, params.on);
      return ok({ enabled: params.on, sync });
    },
  });

  pi.registerTool({
    name: "factory_verdict",
    label: "Factory Verdict",
    description: "Records a review verdict for a PR.",
    promptSnippet: "Record a review verdict on a factory PR",
    promptGuidelines: ["Use factory_verdict after every review round, approve or request changes."],
    parameters: Type.Object({
      pr_number: Type.Integer(),
      verdict: StringEnum(["APPROVE", "REQUEST_CHANGES"] as const),
      summary: Type.String(),
    }),
    async execute(_id, params) {
      const id = store.appendEvent({
        entityKind: "pr",
        entityId: entityId("pr", params.pr_number),
        kind: "review_verdict",
        actor: "reviewer",
        payload: { verdict: params.verdict, summary: params.summary },
      });
      return ok({ eventId: id });
    },
  });

  pi.registerTool({
    name: "factory_plan",
    label: "Factory Plan",
    description:
      "Moves a plan through its lifecycle: draft, review, approve, set_on_line. " +
      "Creates the plans row on draft and appends the matching plan event.",
    promptSnippet: "Draft, review, approve, or put a plan on the line",
    promptGuidelines: ["Use factory_plan for every plan lifecycle step so /factory why shows the planning stage."],
    parameters: Type.Object({
      issue_number: Type.Integer(),
      path: Type.Optional(Type.String({ description: "Plan file path" })),
      action: StringEnum(["draft", "review", "approve", "set_on_line"] as const),
    }),
    async execute(_id, params) {
      const plan = store.applyPlanAction({
        issueNumber: params.issue_number,
        path: params.path,
        action: params.action,
        actor: "orchestrator",
      });
      return ok({ plan });
    },
  });

  pi.registerTool({
    name: "factory_note",
    label: "Factory Note",
    description:
      "Appends a free-form note event. Use action 'addressed' to close a bot_review " +
      "problem or 'resolved' to close an escalation.",
    promptSnippet: "Attach a free-form note to a factory entity",
    promptGuidelines: [
      "Use factory_note with action 'addressed' after fixing bot_review findings, and 'resolved' after an escalation is settled.",
    ],
    parameters: Type.Object({
      entity_kind: StringEnum(["stream", "issue", "pr", "plan"] as const),
      entity_id: Type.String(),
      text: Type.String(),
      action: Type.Optional(Type.String({ description: "addressed | resolved | free-form" })),
    }),
    async execute(_id, params) {
      const id = store.appendEvent({
        entityKind: params.entity_kind,
        entityId: params.entity_id,
        kind: "note",
        actor: "orchestrator",
        payload: { text: params.text, action: params.action },
      });
      return ok({ eventId: id });
    },
  });

  pi.registerTool({
    name: "factory_sync",
    label: "Factory Sync",
    description:
      "Rebuilds the factory store from GitHub: tracker sub-issues and open factory/* PRs, with PR-to-issue links parsed from PR bodies. The store is built from the source of truth, never from hand-written state. Idempotent.",
    promptSnippet: "Rebuild factory state from GitHub",
    promptGuidelines: [
      "Use factory_sync after registering a new tracker issue or opening new factory PRs, and whenever the store might be stale.",
    ],
    parameters: Type.Object({}),
    async execute() {
      const cfg = loadConfig();
      if (!cfg.repo) return ok({ error: "no repo configured" });
      const result = await syncFromGitHub(store, cfg, defaultGh);
      return ok(result);
    },
  });

  pi.registerTool({
    name: "factory_sweep",
    label: "Factory Sweep",
    description:
      "One-shot reconcile: full GitHub sync, merge-close of linked issues, stale local and cursor run reaping, " +
      "cursor auto-discovery, and an orphan issue report. Idempotent; safe to run repeatedly.",
    promptSnippet: "Reconcile factory state: sync, merge-close, reap stale runs, report orphans",
    promptGuidelines: ["Use factory_sweep when the store may have drifted from GitHub or runs look stuck."],
    parameters: Type.Object({}),
    async execute() {
      return ok(await runSweep(store, loadConfig(), defaultGh));
    },
  });
}
