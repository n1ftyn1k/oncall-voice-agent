import type { Llm } from "./llm.ts";

export type FailedRunEvent = { runId: number; attempt: number; workflow: string; branch: string };

export type Incident = {
  /** What GitHub said about the failed run; missing if it could not be read. */
  failure: unknown;
  /** What the agent says when the engineer picks up. */
  briefing: string;
};

/** Longest the phone waits for the model to write the briefing. */
const BRIEFING_TIMEOUT_MS = 20_000;

type WorkflowRunPayload = {
  action?: string;
  repository?: { full_name?: string; default_branch?: string };
  workflow_run?: {
    id: number;
    run_attempt: number;
    name: string | null;
    conclusion: string | null;
    head_branch: string | null;
    head_repository?: { full_name?: string };
  };
};

/**
 * The failed run a GitHub webhook reports, or undefined if it is not worth a
 * phone call. Runs from forks are ignored: a fork's own "main" would otherwise
 * let anyone make the phone ring.
 */
export function failedRunEvent(event: string | undefined, payload: unknown, repo: string): FailedRunEvent | undefined {
  const { action, repository, workflow_run: run } = payload as WorkflowRunPayload;
  if (event !== "workflow_run" || action !== "completed" || run?.conclusion !== "failure") return undefined;
  if (repository?.full_name !== repo || run.head_repository?.full_name !== repo) return undefined;
  if (!run.head_branch || run.head_branch !== repository.default_branch) return undefined;
  return { runId: run.id, attempt: run.run_attempt, workflow: run.name ?? "A workflow", branch: run.head_branch };
}

export async function writeBriefing(llm: Llm, prompt: string, failure: unknown): Promise<string> {
  const signal = AbortSignal.timeout(BRIEFING_TIMEOUT_MS);
  let text = "";
  const messages = [
    { role: "system" as const, content: prompt },
    { role: "user" as const, content: JSON.stringify(failure) },
  ];
  for await (const chunk of llm.stream(messages, signal)) if (typeof chunk === "string") text += chunk;
  // The model client may end quietly when aborted; half a briefing is worse than the plain one.
  signal.throwIfAborted();
  return text.trim();
}

/** Turns failed runs into phone calls that open with a briefing. */
export class Incidents {
  private known = new Map<string, Incident | undefined>();
  private llm: Llm;
  private lookUp: (runId: number) => Promise<unknown>;
  private briefingPrompt: string;
  private placeCall: (incidentId: string) => Promise<void>;

  constructor(opts: {
    llm: Llm;
    lookUp: (runId: number) => Promise<unknown>;
    briefingPrompt: string;
    placeCall: (incidentId: string) => Promise<void>;
  }) {
    this.llm = opts.llm;
    this.lookUp = opts.lookUp;
    this.briefingPrompt = opts.briefingPrompt;
    this.placeCall = opts.placeCall;
  }

  get(id: string): Incident | undefined {
    return this.known.get(id);
  }

  /** The briefing is ready before the phone rings, so the engineer never picks up to silence. */
  async report(run: FailedRunEvent): Promise<void> {
    const id = `${run.runId}-${run.attempt}`;
    if (this.known.has(id)) return;
    this.known.set(id, undefined);

    let failure: unknown;
    let briefing = `Hi, this is your on-call assistant. ${run.workflow} just failed on ${run.branch}. What do you want to do?`;
    try {
      failure = await this.lookUp(run.runId);
      briefing = (await writeBriefing(this.llm, this.briefingPrompt, failure)) || briefing;
    } catch (err) {
      console.error(`[incident ${id}] using the plain briefing:`, err);
    }
    this.known.set(id, { failure, briefing });
    console.log(`[incident ${id}] ${briefing}`);
    await this.placeCall(id);
  }
}
