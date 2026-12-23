import type { Octokit, RestEndpointMethodTypes } from "@octokit/rest";

export type FailedRun = {
  id: number;
  workflow: string;
  headSha: string;
  branch: string;
  commitTitle: string;
  author: string;
  url: string;
  createdAt: string;
  failedJobs: { id: number; name: string; failedStep: string | undefined }[];
};

/** Marks what demo visitors create, so closeDemoWork can tell it apart. */
export const DEMO_BRANCH_PREFIX = "demo-revert-";
export const DEMO_ISSUE_TITLE = "Demo: the build is failing";

type WorkflowRun = RestEndpointMethodTypes["actions"]["getWorkflowRun"]["response"]["data"];

/** The GitHub API has no revert endpoint, so only a simple case is supported. */
export class NotRevertableError extends Error {
  override name = "NotRevertableError";
}

const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z ?/;
const FAILURE_LINE = /error|fail|assert|exception|panic|traceback|!==|expected|##\[error\]/i;
const RUNNER_NOISE = /^(##\[(end)?group\]|Cleaning up orphan processes|Post job cleanup|Terminate orphan process)/;
const CONTEXT_LINES = 3;

/** Pull the lines that explain a failure out of a GitHub Actions job log. */
export function extractFailure(log: string, maxChars: number): string {
  const lines = log.split("\n").map((l) => l.replace(TIMESTAMP, "").trimEnd());
  const keep = new Set<number>();
  lines.forEach((line, i) => {
    if (!FAILURE_LINE.test(line)) return;
    for (let j = Math.max(0, i - 1); j <= Math.min(lines.length - 1, i + CONTEXT_LINES); j++) keep.add(j);
  });
  const picked = keep.size > 0 ? [...keep].sort((a, b) => a - b).map((i) => lines[i]) : lines;
  const text = picked.filter((l) => l && !RUNNER_NOISE.test(l)).join("\n");
  // Errors that matter most are usually at the end.
  return text.length <= maxChars ? text : text.slice(text.length - maxChars);
}

const firstLine = (message: string) => message.split("\n")[0] ?? "";

export class GitHubTools {
  private octokit: Octokit;
  private owner: string;
  private repo: string;

  constructor(opts: { octokit: Octokit; owner: string; repo: string }) {
    this.octokit = opts.octokit;
    this.owner = opts.owner;
    this.repo = opts.repo;
  }

  private get where() {
    return { owner: this.owner, repo: this.repo };
  }

  async latestFailedRun(filter: { branch?: string; notBranch?: string } = {}): Promise<FailedRun | undefined> {
    const { data } = await this.octokit.rest.actions.listWorkflowRunsForRepo({
      ...this.where,
      status: "failure",
      per_page: filter.notBranch ? 30 : 1,
      ...(filter.branch && { branch: filter.branch }),
    });
    const run = data.workflow_runs.find((r) => !filter.notBranch || r.head_branch !== filter.notBranch);
    return run && this.withFailedJobs(run);
  }

  async failedRun(runId: number): Promise<FailedRun> {
    const { data } = await this.octokit.rest.actions.getWorkflowRun({ ...this.where, run_id: runId });
    return this.withFailedJobs(data);
  }

  private async withFailedJobs(run: WorkflowRun): Promise<FailedRun> {
    const { data: jobs } = await this.octokit.rest.actions.listJobsForWorkflowRun({ ...this.where, run_id: run.id, filter: "latest" });
    return {
      id: run.id,
      workflow: run.name ?? "workflow",
      headSha: run.head_sha,
      branch: run.head_branch ?? "",
      commitTitle: firstLine(run.head_commit?.message ?? ""),
      author: run.actor?.login ?? "unknown",
      url: run.html_url,
      createdAt: run.created_at,
      failedJobs: jobs.jobs
        .filter((j) => j.conclusion === "failure")
        .map((j) => ({ id: j.id, name: j.name, failedStep: j.steps?.find((s) => s.conclusion === "failure")?.name })),
    };
  }

  async failureLog(jobId: number, maxChars = 1500): Promise<string> {
    const { data } = await this.octokit.rest.actions.downloadJobLogsForWorkflowRun({ ...this.where, job_id: jobId });
    return extractFailure(String(data), maxChars);
  }

  async rerunFailedJobs(runId: number): Promise<void> {
    await this.octokit.rest.actions.reRunWorkflowFailedJobs({ ...this.where, run_id: runId });
  }

  async runProgress(runId: number): Promise<{ status: string | null; conclusion: string | null; attempt: number }> {
    const { data } = await this.octokit.rest.actions.getWorkflowRun({ ...this.where, run_id: runId });
    return { status: data.status, conclusion: data.conclusion, attempt: data.run_attempt ?? 1 };
  }

  async branchTip(branch: string): Promise<string> {
    const { data } = await this.octokit.rest.repos.getBranch({ ...this.where, branch });
    return data.commit.sha;
  }

  async startWorkflow(workflow: string, ref: string): Promise<void> {
    await this.octokit.rest.actions.createWorkflowDispatch({ ...this.where, workflow_id: workflow, ref });
  }

  /** Closes what demo visitors opened before `cutoff`: revert pull requests into `branch`, and issues. */
  async closeDemoWork(branch: string, cutoff: Date): Promise<void> {
    const isOld = (item: { created_at: string }) => Date.parse(item.created_at) < cutoff.getTime();
    const { data: prs } = await this.octokit.rest.pulls.list({ ...this.where, state: "open", base: branch, per_page: 100 });
    for (const pr of prs.filter(isOld)) {
      // Anyone can open a pull request here from a fork, so only touch branches this app made.
      if (!pr.head.ref.startsWith(DEMO_BRANCH_PREFIX) || pr.head.repo?.full_name !== `${this.owner}/${this.repo}`) continue;
      await this.octokit.rest.pulls.update({ ...this.where, pull_number: pr.number, state: "closed" });
      await this.octokit.rest.git.deleteRef({ ...this.where, ref: `heads/${pr.head.ref}` });
    }
    const { data: issues } = await this.octokit.rest.issues.listForRepo({ ...this.where, state: "open", per_page: 100 });
    for (const issue of issues.filter(isOld)) {
      if (issue.pull_request || issue.title !== DEMO_ISSUE_TITLE) continue;
      await this.octokit.rest.issues.update({ ...this.where, issue_number: issue.number, state: "closed" });
    }
  }

  /**
   * Opens a pull request that reverts `sha` on `branch`. Only works when `sha` is
   * still the branch tip and has one parent: the revert is then exactly the
   * parent's tree, with no merge needed. Asking twice returns the PR already open.
   */
  async revertViaPullRequest(
    sha: string,
    branch: string,
    revertBranch = `revert-${sha.slice(0, 7)}`,
  ): Promise<{ number: number; url: string; branch: string; existing: boolean }> {
    const { data: open } = await this.octokit.rest.pulls.list({ ...this.where, state: "open", head: `${this.owner}:${revertBranch}` });
    if (open[0]) return { number: open[0].number, url: open[0].html_url, branch: revertBranch, existing: true };

    const [{ data: tip }, commit] = await Promise.all([
      this.octokit.rest.repos.getBranch({ ...this.where, branch }),
      this.octokit.rest.git.getCommit({ ...this.where, commit_sha: sha }).then((r) => r.data, () => undefined),
    ]);
    if (tip.commit.sha !== sha || !commit) {
      throw new NotRevertableError(`${sha.slice(0, 7)} is no longer the latest commit on ${branch}`);
    }
    const parentSha = commit.parents[0]?.sha;
    if (commit.parents.length !== 1 || !parentSha) {
      throw new NotRevertableError(`${sha.slice(0, 7)} is a merge or root commit`);
    }
    const { data: parent } = await this.octokit.rest.git.getCommit({ ...this.where, commit_sha: parentSha });

    const title = `Revert "${firstLine(commit.message)}"`;
    const { data: revert } = await this.octokit.rest.git.createCommit({
      ...this.where,
      message: `${title}\n\nThis reverts commit ${sha}.`,
      tree: parent.tree.sha,
      parents: [sha],
    });
    try {
      await this.octokit.rest.git.createRef({ ...this.where, ref: `refs/heads/${revertBranch}`, sha: revert.sha });
    } catch (err) {
      // Left over from an earlier revert whose PR was closed: it is ours, so point it at the new commit.
      if ((err as { status?: number }).status !== 422) throw err;
      await this.octokit.rest.git.updateRef({ ...this.where, ref: `heads/${revertBranch}`, sha: revert.sha, force: true });
    }
    const { data: pr } = await this.octokit.rest.pulls.create({
      ...this.where,
      title,
      head: revertBranch,
      base: branch,
      body: `Reverts ${sha}. Opened by the on-call voice agent after a spoken confirmation.`,
    });
    return { number: pr.number, url: pr.html_url, branch: revertBranch, existing: false };
  }

  async createIssue(opts: { title: string; body: string; assignees?: string[] }): Promise<{ number: number; url: string }> {
    const { data } = await this.octokit.rest.issues.create({ ...this.where, ...opts });
    return { number: data.number, url: data.html_url };
  }
}
