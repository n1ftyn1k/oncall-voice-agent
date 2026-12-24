import { appendFileSync } from "node:fs";
import type { FailedRun, GitHubTools } from "./github.ts";
import type { ToolSpec } from "./llm.ts";

export type ToolArgs = Record<string, unknown>;

export type Tool = {
  spec: ToolSpec;
  /**
   * Present on tools that change something. The call then waits until the caller
   * says "confirm"; this returns what will be done, in words a voice can read.
   */
  confirmation?: (args: ToolArgs) => string;
  run: (args: ToolArgs) => Promise<unknown>;
  /** Called when a call connects, to start slow lookups while the greeting plays. */
  warm?: () => void;
};

export type AuditEntry = {
  time: string;
  callSid: string | undefined;
  tool: string;
  args: ToolArgs;
  outcome: "awaiting_confirmation" | "cancelled" | "done" | "failed";
  result?: string;
};

export type Audit = (entry: AuditEntry) => void;

export function jsonlAudit(path: string): Audit {
  return (entry) => appendFileSync(path, `${JSON.stringify(entry)}\n`);
}

const CONFIRMATION = /^((yes|yeah|yep|ok|okay|sure|please|i) )*confirm(ed)?( (confirm|it|that|this|(the )?(revert|rerun|issue)|please|now|yes|thanks|thank you))*$/;

/**
 * Only an explicit "confirm" counts. "yes" alone is too easy for speech-to-text to invent.
 * Every word has to be on the list, so "confirm which commit" is a question and not a go-ahead,
 * and an action named along with it has to be `tool`, the one that is waiting.
 */
export function isConfirmation(utterance: string, tool: string): boolean {
  const said = utterance.toLowerCase().replace(/[.,!]/g, " ").replace(/\bre[- ]run\b/g, "rerun").replace(/\s+/g, " ").trim();
  const named = said.match(/\b(revert|rerun|issue)\b/g) ?? [];
  return CONFIRMATION.test(said) && named.every((action) => tool.includes(action));
}

function text(args: ToolArgs, name: string): string {
  const value = args[name];
  if (typeof value !== "string" || !value.trim()) throw new Error(`missing ${name}`);
  return value.trim();
}

function int(args: ToolArgs, name: string): number {
  const value = Number(args[name]);
  if (!Number.isInteger(value) || value <= 0) throw new Error(`missing ${name}`);
  return value;
}

const object = (properties: Record<string, unknown>, required: string[]) => ({ type: "object", properties, required });

/** A short commit id with its characters apart. Models drop or swap some when they spell it themselves. */
export const spokenCommitId = (sha: string) => [...sha.slice(0, 7)].join(" ");

/** What the model gets to see about a failed run. */
export async function describeFailure(gh: GitHubTools, run: FailedRun) {
  const job = run.failedJobs[0];
  return {
    run_id: run.id,
    workflow: run.workflow,
    branch: run.branch,
    sha: run.headSha,
    spoken_commit_id: spokenCommitId(run.headSha),
    commit_title: run.commitTitle,
    author: run.author,
    failed_job: job?.name,
    failed_step: job?.failedStep,
    log_excerpt: job ? await gh.failureLog(job.id) : undefined,
  };
}

/** `demoBranch` is broken on purpose for demo visitors, so the engineer never hears about it. */
export function githubTools(gh: GitHubTools, demoBranch?: string): Tool[] {
  const lookUpFailure = async () => {
    const run = await gh.latestFailedRun({ notBranch: demoBranch });
    return run ? describeFailure(gh, run) : "No failed CI runs found.";
  };
  // Started at call setup and used by the first lookup only: later ones may follow a rerun.
  let warmed: Promise<unknown> | undefined;

  return [
    {
      spec: {
        name: "get_ci_failure",
        description: "Get the latest failed CI run: which commit and author, which step failed, and the error lines from its log.",
        parameters: object({}, []),
      },
      warm: () => {
        warmed = lookUpFailure();
        warmed.catch(() => {}); // a failed warm-up is retried by run()
      },
      run: async () => {
        const result = warmed ?? lookUpFailure();
        warmed = undefined;
        return result.catch(() => lookUpFailure());
      },
    },
    {
      spec: {
        name: "rerun_failed_jobs",
        description: "Rerun only the failed jobs of a CI run. Call it as soon as the caller asks, without asking them first: it does not run yet, it tells you what to ask.",
        parameters: object({ run_id: { type: "integer", description: "run_id from get_ci_failure" } }, ["run_id"]),
      },
      confirmation: (args) => `rerun the failed jobs of run ${int(args, "run_id")}`,
      run: async (args) => {
        await gh.rerunFailedJobs(int(args, "run_id"));
        return "Rerun started.";
      },
    },
    {
      spec: {
        name: "revert_commit",
        description:
          "Open a pull request that reverts a commit. Only works if it is still the latest commit on the branch. Call it as soon as the caller asks, without asking them first: it does not run yet, it tells you what to ask.",
        parameters: object(
          { sha: { type: "string", description: "sha from get_ci_failure" }, branch: { type: "string" } },
          ["sha", "branch"],
        ),
      },
      confirmation: (args) => `open a pull request reverting commit ${spokenCommitId(text(args, "sha"))} on ${text(args, "branch")}`,
      run: async (args) => {
        const pr = await gh.revertViaPullRequest(text(args, "sha"), text(args, "branch"));
        return pr.existing
          ? `A revert pull request for that commit is already open: number ${pr.number}. Nothing new was created.`
          : `Opened revert pull request number ${pr.number}.`;
      },
    },
    {
      spec: {
        name: "create_issue",
        description: "Open a GitHub issue. Call it as soon as the caller asks, without asking them first: it does not run yet, it tells you what to ask.",
        parameters: object({ title: { type: "string" }, body: { type: "string" } }, ["title", "body"]),
      },
      confirmation: (args) => `open an issue titled "${text(args, "title")}"`,
      run: async (args) => {
        const issue = await gh.createIssue({ title: text(args, "title"), body: text(args, "body") });
        return `Opened issue number ${issue.number}.`;
      },
    },
  ];
}
