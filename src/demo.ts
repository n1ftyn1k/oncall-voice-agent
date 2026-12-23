import { randomUUID } from "node:crypto";
import { describeFailure, spokenCommitId, type Tool } from "./agent.ts";
import { DEMO_BRANCH_PREFIX, DEMO_ISSUE_TITLE, type FailedRun, type GitHubTools } from "./github.ts";
import { writeBriefing, type Incident } from "./incident.ts";
import type { Llm } from "./llm.ts";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

/** The sandbox workflow that fails on the demo branch. It must allow workflow_dispatch. */
const WORKFLOW = "ci.yml";
// GitHub refuses reruns 30 days after a run started, and after 50 of them:
// https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs
const MAX_RUN_AGE_MS = 20 * DAY;
const MAX_ATTEMPTS = 20;
/** How long visitors can look at the pull request or issue they opened. */
const KEEP_DEMO_WORK_MS = HOUR;
const UPKEEP_EVERY_MS = HOUR;
const RETRY_MS = 60 * 1000;
const MAX_POLLS = 30;

/** Bounds what visitors can spend. Counts live in memory, so a restart clears them. */
export class CallLimits {
  private perNumber: number;
  private perDay: number;
  private atOnce: number;
  private now: () => number;
  private day = -1;
  private total = 0;
  private byNumber = new Map<string, number>();
  private active = 0;

  constructor(opts: { perNumber: number; perDay: number; atOnce: number; now?: () => number }) {
    this.perNumber = opts.perNumber;
    this.perDay = opts.perDay;
    this.atOnce = opts.atOnce;
    this.now = opts.now ?? Date.now;
  }

  /** Counts the call and returns undefined, or returns what to tell a caller who has to wait. */
  admit(from: string): string | undefined {
    const today = Math.floor(this.now() / DAY);
    if (today !== this.day) {
      this.day = today;
      this.total = 0;
      this.byNumber.clear();
    }
    if (this.active >= this.atOnce) return "All demo lines are busy right now. Please call back in a few minutes.";
    const calls = this.byNumber.get(from) ?? 0;
    if (calls >= this.perNumber || this.total >= this.perDay) {
      return "This demo has reached its limit of calls for today. Please call back tomorrow.";
    }
    this.byNumber.set(from, calls + 1);
    this.total++;
    return undefined;
  }

  opened(): void {
    this.active++;
  }

  closed(): void {
    this.active--;
  }
}

/**
 * Keeps one build broken on the sandbox's demo branch for visitors to fix. The
 * branch itself never changes, so every visitor starts from the same failure.
 */
export class DemoDesk {
  /** The failure every demo call opens with. Undefined until upkeep has found or made one. */
  incident: Incident | undefined;
  private run: FailedRun | undefined;
  private briefed = false;
  private gh: GitHubTools;
  private llm: Llm;
  private branch: string;
  private briefingPrompt: string;
  private now: () => number;
  private pollMs: number;

  constructor(opts: { gh: GitHubTools; llm: Llm; branch: string; briefingPrompt: string; now?: () => number; pollMs?: number }) {
    this.gh = opts.gh;
    this.llm = opts.llm;
    this.branch = opts.branch;
    this.briefingPrompt = opts.briefingPrompt;
    this.now = opts.now ?? Date.now;
    this.pollMs = opts.pollMs ?? 10_000;
  }

  async start(): Promise<void> {
    await this.upkeep().catch((err) => console.error("[demo] upkeep failed:", err));
    // Visitors are turned away until the first upkeep works, so do not wait an hour for that.
    setTimeout(() => void this.start(), this.incident ? UPKEEP_EVERY_MS : RETRY_MS).unref();
  }

  async upkeep(): Promise<void> {
    await this.gh.closeDemoWork(this.branch, new Date(this.now() - KEEP_DEMO_WORK_MS));
    // A run being rerun is not listed as failed, but it will be again in a minute.
    if (this.run && (await this.gh.runProgress(this.run.id)).status !== "completed") return;

    const found = await this.gh.latestFailedRun({ branch: this.branch });
    const run = found && (await this.isUsable(found)) ? found : await this.breakBuild(found?.id);
    if (run.id === this.run?.id && this.briefed) return;

    const failure = await describeFailure(this.gh, run);
    let briefing = `Hi, this is the on-call assistant demo. ${run.workflow} failed on the ${this.branch} branch. Ask me what broke, or ask for a rerun, a revert or an issue.`;
    this.briefed = false;
    try {
      briefing = (await writeBriefing(this.llm, this.briefingPrompt, failure)) || briefing;
      this.briefed = true;
    } catch (err) {
      console.error("[demo] using the plain briefing:", err);
    }
    this.run = run;
    this.incident = { failure, briefing };
    console.log(`[demo] ready with run ${run.id}: ${briefing}`);
  }

  private async isUsable(run: FailedRun): Promise<boolean> {
    if (this.now() - Date.parse(run.createdAt) > MAX_RUN_AGE_MS) return false;
    const [{ attempt }, tip] = await Promise.all([this.gh.runProgress(run.id), this.gh.branchTip(this.branch)]);
    // Only the branch tip can be reverted.
    return attempt < MAX_ATTEMPTS && tip === run.headSha;
  }

  private async breakBuild(previousId: number | undefined): Promise<FailedRun> {
    console.log(`[demo] starting a new build on ${this.branch}`);
    await this.gh.startWorkflow(WORKFLOW, this.branch);
    for (let i = 0; i < MAX_POLLS; i++) {
      await new Promise((r) => setTimeout(r, this.pollMs));
      const run = await this.gh.latestFailedRun({ branch: this.branch });
      if (run && run.id !== previousId) return run;
    }
    throw new Error(`the new build on ${this.branch} did not fail in time`);
  }

  /**
   * Tools for one call. They take no arguments, so nothing a stranger says can
   * reach another branch or run, or end up as text in a public issue.
   */
  tools(): Tool[] {
    const { run, incident } = this;
    if (!run || !incident) return [];
    const revertBranch = `${DEMO_BRANCH_PREFIX}${randomUUID().slice(0, 8)}`;
    let rerun = false;
    let issue: number | undefined;
    const spec = (name: string, description: string) => ({ name, description, parameters: { type: "object", properties: {}, required: [] } });
    const WAITS = "Call it as soon as the caller asks, without asking them first: it does not run yet, it tells you what to ask.";

    return [
      {
        spec: spec("get_ci_failure", "Get the failed CI run: which commit and author, which step failed, the error lines from its log, and how its latest attempt is doing."),
        run: async () => ({ ...(incident.failure as object), latest_attempt: await this.gh.runProgress(run.id) }),
      },
      {
        spec: spec("rerun_failed_jobs", `Rerun the failed jobs of this CI run. ${WAITS}`),
        confirmation: () => "rerun the failed jobs",
        run: async () => {
          if (rerun) return "Already rerun once on this call, which is the limit for the demo.";
          await this.gh.rerunFailedJobs(run.id);
          rerun = true;
          return "Rerun started. It takes under a minute, and will fail again because the code has not changed.";
        },
      },
      {
        spec: spec("revert_commit", `Open a pull request that reverts the commit that broke the build. ${WAITS}`),
        confirmation: () => `open a pull request reverting commit ${spokenCommitId(run.headSha)} on ${this.branch}`,
        run: async () => {
          const pr = await this.gh.revertViaPullRequest(run.headSha, this.branch, revertBranch);
          return pr.existing
            ? `Already open from earlier in this call: revert pull request number ${pr.number}.`
            : `Opened revert pull request number ${pr.number}.`;
        },
      },
      {
        spec: spec("create_issue", `Open a GitHub issue about this failure. The title and text are fixed in the demo. ${WAITS}`),
        confirmation: () => "open an issue about the failed build",
        run: async () => {
          if (issue) return `Already opened on this call: issue number ${issue}.`;
          const step = run.failedJobs[0]?.failedStep ?? run.workflow;
          const body = `"${step}" failed at ${run.headSha} on \`${this.branch}\`: ${run.url}\n\nOpened by a visitor to the on-call voice agent demo. It closes by itself after about an hour.`;
          issue = (await this.gh.createIssue({ title: DEMO_ISSUE_TITLE, body })).number;
          return `Opened issue number ${issue}.`;
        },
      },
    ];
  }
}
