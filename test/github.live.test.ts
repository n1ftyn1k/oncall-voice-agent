// Runs against a real sandbox repo whose latest commit on main breaks CI.
// Opt-in: GITHUB_TOKEN=... SANDBOX_REPO=owner/name npm run test:live
// Everything it creates (issue, revert branch, PR) is closed or deleted afterwards.
// The last test reruns the failed CI run; wait for it to fail again (~1 min) before rerunning the suite.
import { describe, test } from "vitest";
import assert from "node:assert/strict";
import { Octokit } from "@octokit/rest";
import { GitHubTools } from "../src/github.ts";

const token = process.env.GITHUB_TOKEN;
const [owner = "", repo = ""] = (process.env.SANDBOX_REPO ?? "").split("/");
const enabled = Boolean(token && owner && repo);

describe.skipIf(!enabled)("GitHub tools against the sandbox repo", { timeout: 60_000 }, () => {
  const octokit = new Octokit({ auth: token });
  const tools = new GitHubTools({ octokit, owner, repo });
  const where = { owner, repo };

  test("finds the failed run for the tip of main and the failing step", async () => {
    const { data: main } = await octokit.rest.repos.getBranch({ ...where, branch: "main" });
    const run = await tools.latestFailedRun({ branch: "main" });
    assert.ok(run, "expected a failed run");
    assert.equal(run.headSha, main.commit.sha);
    assert.equal(run.failedJobs[0]?.failedStep, "Run tests");
  });

  test("pulls the assertion error out of the job log", async () => {
    const run = await tools.latestFailedRun({ branch: "main" });
    const excerpt = await tools.failureLog(run!.failedJobs[0]!.id);
    assert.match(excerpt, /add\(2, 2\) should be 4/);
  });

  test("files an issue", async () => {
    const issue = await tools.createIssue({ title: "Live test: CI failing", body: "Created by the live test suite." });
    try {
      assert.ok(issue.number > 0);
    } finally {
      await octokit.rest.issues.update({ ...where, issue_number: issue.number, state: "closed" });
    }
  });

  test("opens a revert PR whose tree matches the commit before the breakage", async () => {
    const run = await tools.latestFailedRun({ branch: "main" });
    const pr = await tools.revertViaPullRequest(run!.headSha, "main");
    try {
      const { data: bad } = await octokit.rest.git.getCommit({ ...where, commit_sha: run!.headSha });
      const { data: parent } = await octokit.rest.git.getCommit({ ...where, commit_sha: bad.parents[0]!.sha });
      const { data: prData } = await octokit.rest.pulls.get({ ...where, pull_number: pr.number });
      const { data: revert } = await octokit.rest.git.getCommit({ ...where, commit_sha: prData.head.sha });
      assert.equal(revert.tree.sha, parent.tree.sha);
      assert.equal(prData.base.ref, "main");
    } finally {
      await octokit.rest.pulls.update({ ...where, pull_number: pr.number, state: "closed" });
      await octokit.rest.git.deleteRef({ ...where, ref: `heads/${pr.branch}` });
    }
  });

  test("a repeat revert returns the open PR, and a leftover branch is reused", async () => {
    const run = await tools.latestFailedRun({ branch: "main" });
    const first = await tools.revertViaPullRequest(run!.headSha, "main");
    let last = first;
    try {
      const again = await tools.revertViaPullRequest(run!.headSha, "main");
      assert.deepEqual([again.number, again.existing], [first.number, true]);

      // Close without deleting the branch, as a person closing the PR in the UI might.
      await octokit.rest.pulls.update({ ...where, pull_number: first.number, state: "closed" });
      last = await tools.revertViaPullRequest(run!.headSha, "main");
      assert.equal(last.existing, false);
      assert.notEqual(last.number, first.number);
    } finally {
      await octokit.rest.pulls.update({ ...where, pull_number: last.number, state: "closed" });
      await octokit.rest.git.deleteRef({ ...where, ref: `heads/${last.branch}` });
    }
  });

  test("reruns the failed jobs", async () => {
    const run = await tools.latestFailedRun({ branch: "main" });
    const before = (await octokit.rest.actions.getWorkflowRun({ ...where, run_id: run!.id })).data.run_attempt ?? 1;
    await tools.rerunFailedJobs(run!.id);
    // GitHub bumps run_attempt a few seconds after accepting the rerun.
    let attempt = before;
    for (let i = 0; i < 10 && attempt <= before; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      attempt = (await octokit.rest.actions.getWorkflowRun({ ...where, run_id: run!.id })).data.run_attempt ?? before;
    }
    assert.ok(attempt > before, `expected a new attempt after ${before}, got ${attempt}`);
  });
});
