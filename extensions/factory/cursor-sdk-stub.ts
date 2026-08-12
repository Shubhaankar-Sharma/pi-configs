// Local stub for @cursor/sdk, injected via node:test mock.module.
// Records construction and send calls so tests can assert dispatch behavior.

export interface StubRunBehavior {
  result?: {
    status: string;
    result?: string;
    error?: { message: string };
    git?: { branches: Array<{ repoUrl: string; branch?: string; prUrl?: string }> };
  };
  hang?: boolean;
  waitError?: Error;
}

export const stubState = {
  createArgs: [] as unknown[],
  sentPrompts: [] as string[],
  getRunArgs: [] as unknown[],
  behaviour: { result: { status: "finished", result: "done" } } as StubRunBehavior,
  cancelled: [] as string[],
};

let counter = 0;

export function resetStub(): void {
  stubState.createArgs.length = 0;
  stubState.sentPrompts.length = 0;
  stubState.getRunArgs.length = 0;
  stubState.cancelled.length = 0;
  stubState.behaviour = { result: { status: "finished", result: "done" } };
  counter = 0;
}

class StubRun {
  readonly id: string;
  readonly agentId: string;

  constructor(id: string, agentId: string) {
    this.id = id;
    this.agentId = agentId;
  }

  async wait() {
    const b = stubState.behaviour;
    if (b.hang) return new Promise(() => {});
    if (b.waitError) throw b.waitError;
    return { id: this.id, ...b.result };
  }

  async cancel() {
    stubState.cancelled.push(this.id);
  }
}

export class Agent {
  static async create(options: unknown) {
    stubState.createArgs.push(options);
    counter += 1;
    const agentId = `bc-stub-${counter}`;
    return {
      agentId,
      async send(prompt: string) {
        stubState.sentPrompts.push(prompt);
        return new StubRun(`run-stub-${counter}`, agentId);
      },
    };
  }

  static async getRun(runId: string, options: unknown) {
    stubState.getRunArgs.push([runId, options]);
    const agentId = (options as { agentId?: string }).agentId ?? "bc-unknown";
    return new StubRun(runId, agentId);
  }
}
