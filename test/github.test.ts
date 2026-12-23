import { test } from "vitest";
import assert from "node:assert/strict";
import type { Octokit } from "@octokit/rest";
import { DEMO_ISSUE_TITLE, GitHubTools, NotRevertableError, extractFailure } from "../src/github.ts";

type Call = { method: string; params: Record<string, unknown> };

// Records every call and answers from a small script of canned responses.
function fakeOctokit(responses: Record<string, (params: any) => unknown>) {
  const calls: Call[] = [];
  const handler = (ns: string) =>
    new Proxy({}, {
      get: (_t, name: string) => async (params: Record<string, unknown>) => {
        const method = `${ns}.${name}`;
        calls.push({ method, params });
        const respond = responses[method];
        if (!respond) throw new Error(`unexpected call ${method}`);
        return { data: respond(params) };
      },
    });
  const rest = new Proxy({}, { get: (_t, ns: string) => handler(ns) });
  return { octokit: { rest } as unknown as Octokit, calls };
}

const repo = { owner: "me", repo: "sandbox" };

test("latestFailedRun returns the newest failed run with its failed jobs and steps", async () => {
  const { octokit, calls } = fakeOctokit({
    "actions.listWorkflowRunsForRepo": () => ({
      workflow_runs: [{
        id: 42, name: "CI", head_sha: "abc1234def", head_branch: "main",
        head_commit: { message: "refactor: speed up add\n\nbody" }, actor: { login: "dev" },
        html_url: "https://github.com/me/sandbox/actions/runs/42", created_at: "2026-12-21T10:00:00Z",
      }],
    }),
    "actions.listJobsForWorkflowRun": () => ({
      jobs: [
        { id: 7, name: "test", conclusion: "failure", steps: [
          { name: "Set up job", conclusion: "success" },
          { name: "Run tests", conclusion: "failure" },
        ] },
        { id: 8, name: "lint", conclusion: "success", steps: [] },
      ],
    }),
  });
  const run = await new GitHubTools({ octokit, ...repo }).latestFailedRun();

  assert.deepEqual(run, {
    id: 42, workflow: "CI", headSha: "abc1234def", branch: "main",
    commitTitle: "refactor: speed up add", author: "dev",
    url: "https://github.com/me/sandbox/actions/runs/42", createdAt: "2026-12-21T10:00:00Z",
    failedJobs: [{ id: 7, name: "test", failedStep: "Run tests" }],
  });
  assert.deepEqual(calls[0]?.params, { ...repo, status: "failure", per_page: 1 });
});

test("latestFailedRun returns undefined when nothing has failed", async () => {
  const { octokit } = fakeOctokit({ "actions.listWorkflowRunsForRepo": () => ({ workflow_runs: [] }) });
  assert.equal(await new GitHubTools({ octokit, ...repo }).latestFailedRun(), undefined);
});

test("failedRun describes one given run, not the latest", async () => {
  const { octokit, calls } = fakeOctokit({
    "actions.getWorkflowRun": () => ({
      id: 41, name: "CI", head_sha: "abc1234def", head_branch: "main", head_commit: { message: "fix: x" },
      actor: { login: "dev" }, html_url: "u", created_at: "t",
    }),
    "actions.listJobsForWorkflowRun": () => ({ jobs: [{ id: 7, name: "test", conclusion: "failure", steps: [] }] }),
  });
  const run = await new GitHubTools({ octokit, ...repo }).failedRun(41);
  assert.equal(run.id, 41);
  assert.equal(run.failedJobs[0]?.id, 7);
  assert.deepEqual(calls[0]?.params, { ...repo, run_id: 41 });
});

test("extractFailure keeps the error lines and drops timestamps and noise", () => {
  const log = [
    "2026-12-21T10:00:01.0000000Z ##[group]Run node test.js",
    "2026-12-21T10:00:01.1000000Z node test.js",
    "2026-12-21T10:00:01.2000000Z ##[endgroup]",
    "2026-12-21T10:00:02.0000000Z node:assert:128",
    "2026-12-21T10:00:02.0000000Z AssertionError [ERR_ASSERTION]: add(2, 2) should be 4",
    "2026-12-21T10:00:02.0000000Z 5 !== 4",
    "2026-12-21T10:00:02.0000000Z     at file:///home/runner/work/test.js:4:8",
    "2026-12-21T10:00:03.0000000Z ##[error]Process completed with exit code 1.",
    "2026-12-21T10:00:04.0000000Z Cleaning up orphan processes",
  ].join("\n");
  const excerpt = extractFailure(log, 2000);
  assert.match(excerpt, /AssertionError \[ERR_ASSERTION\]: add\(2, 2\) should be 4/);
  assert.match(excerpt, /5 !== 4/);
  assert.match(excerpt, /Process completed with exit code 1/);
  assert.doesNotMatch(excerpt, /2026-12-21T/);
  assert.doesNotMatch(excerpt, /Cleaning up orphan processes/);
});

test("extractFailure falls back to the end of the log and respects the size limit", () => {
  const log = Array.from({ length: 500 }, (_, i) => `line ${i}`).join("\n");
  const excerpt = extractFailure(log, 100);
  assert.ok(excerpt.length <= 100);
  assert.match(excerpt, /line 499$/);
});

test("rerunFailedJobs reruns only the failed jobs of the run", async () => {
  const { octokit, calls } = fakeOctokit({ "actions.reRunWorkflowFailedJobs": () => ({}) });
  await new GitHubTools({ octokit, ...repo }).rerunFailedJobs(42);
  assert.deepEqual(calls, [{ method: "actions.reRunWorkflowFailedJobs", params: { ...repo, run_id: 42 } }]);
});

test("revertViaPullRequest opens a PR whose commit restores the parent's tree", async () => {
  const sha = "bad0000000000000000000000000000000000000";
  const { octokit, calls } = fakeOctokit({
    "repos.getBranch": () => ({ commit: { sha } }),
    "git.getCommit": ({ commit_sha }) =>
      commit_sha === sha
        ? { sha, message: "refactor: speed up add\n\ndetails", tree: { sha: "treeBad" }, parents: [{ sha: "good111" }] }
        : { sha: "good111", message: "feat: add", tree: { sha: "treeGood" }, parents: [] },
    "git.createCommit": () => ({ sha: "revert999" }),
    "git.createRef": () => ({}),
    "pulls.list": () => [],
    "pulls.create": () => ({ number: 5, html_url: "https://github.com/me/sandbox/pull/5" }),
  });
  const pr = await new GitHubTools({ octokit, ...repo }).revertViaPullRequest(sha, "main");

  assert.deepEqual(pr, { number: 5, url: "https://github.com/me/sandbox/pull/5", branch: "revert-bad0000", existing: false });
  const byMethod = Object.fromEntries(calls.map((c) => [c.method, c.params]));
  assert.deepEqual(byMethod["git.createCommit"], {
    ...repo,
    message: `Revert "refactor: speed up add"\n\nThis reverts commit ${sha}.`,
    tree: "treeGood",
    parents: [sha],
  });
  assert.deepEqual(byMethod["git.createRef"], { ...repo, ref: "refs/heads/revert-bad0000", sha: "revert999" });
  assert.equal(byMethod["pulls.create"]?.head, "revert-bad0000");
  assert.equal(byMethod["pulls.create"]?.base, "main");
  assert.equal(byMethod["pulls.create"]?.title, 'Revert "refactor: speed up add"');
});

test("revertViaPullRequest refuses when the commit is no longer the branch tip", async () => {
  const { octokit, calls } = fakeOctokit({ "pulls.list": () => [], "repos.getBranch": () => ({ commit: { sha: "newer" } }) });
  await assert.rejects(new GitHubTools({ octokit, ...repo }).revertViaPullRequest("older", "main"), NotRevertableError);
  assert.deepEqual(calls.filter((c) => /\.(create|update|delete)/.test(c.method)).map((c) => c.method), [], "nothing is written");
});

test("revertViaPullRequest refuses merge commits", async () => {
  const { octokit } = fakeOctokit({
    "pulls.list": () => [],
    "repos.getBranch": () => ({ commit: { sha: "merge1" } }),
    "git.getCommit": () => ({ sha: "merge1", message: "Merge", tree: { sha: "t" }, parents: [{ sha: "p1" }, { sha: "p2" }] }),
  });
  await assert.rejects(new GitHubTools({ octokit, ...repo }).revertViaPullRequest("merge1", "main"), NotRevertableError);
});

test("createIssue files an issue and returns its number and link", async () => {
  const { octokit, calls } = fakeOctokit({
    "issues.create": () => ({ number: 12, html_url: "https://github.com/me/sandbox/issues/12" }),
  });
  const issue = await new GitHubTools({ octokit, ...repo }).createIssue({ title: "CI failing", body: "details", assignees: ["sam"] });
  assert.deepEqual(issue, { number: 12, url: "https://github.com/me/sandbox/issues/12" });
  assert.deepEqual(calls[0]?.params, { ...repo, title: "CI failing", body: "details", assignees: ["sam"] });
});

test("revertViaPullRequest returns the revert PR that is already open instead of failing", async () => {
  const sha = "bad0000000000000000000000000000000000000";
  const { octokit, calls } = fakeOctokit({
    "pulls.list": () => [{ number: 9, html_url: "https://github.com/me/sandbox/pull/9" }],
  });
  const pr = await new GitHubTools({ octokit, ...repo }).revertViaPullRequest(sha, "main");

  assert.deepEqual(pr, { number: 9, url: "https://github.com/me/sandbox/pull/9", branch: "revert-bad0000", existing: true });
  assert.deepEqual(calls, [{ method: "pulls.list", params: { ...repo, state: "open", head: "me:revert-bad0000" } }]);
});

test("revertViaPullRequest reuses a leftover revert branch from a closed PR", async () => {
  const sha = "bad0000000000000000000000000000000000000";
  const { octokit, calls } = fakeOctokit({
    "pulls.list": () => [],
    "repos.getBranch": () => ({ commit: { sha } }),
    "git.getCommit": ({ commit_sha }) =>
      commit_sha === sha
        ? { sha, message: "refactor: speed up add", tree: { sha: "treeBad" }, parents: [{ sha: "good111" }] }
        : { sha: "good111", message: "feat: add", tree: { sha: "treeGood" }, parents: [] },
    "git.createCommit": () => ({ sha: "revert999" }),
    "git.createRef": () => {
      throw Object.assign(new Error("Reference already exists"), { status: 422 });
    },
    "git.updateRef": () => ({}),
    "pulls.create": () => ({ number: 10, html_url: "https://github.com/me/sandbox/pull/10" }),
  });
  const pr = await new GitHubTools({ octokit, ...repo }).revertViaPullRequest(sha, "main");

  assert.equal(pr.number, 10);
  assert.deepEqual(calls.find((c) => c.method === "git.updateRef")?.params, {
    ...repo, ref: "heads/revert-bad0000", sha: "revert999", force: true,
  });
});

const listed = (id: number, branch: string) => ({
  id, name: "CI", head_sha: "abc", head_branch: branch, head_commit: { message: "m" }, actor: { login: "dev" }, html_url: "u", created_at: "t",
});

test("latestFailedRun can look at one branch, or skip one", async () => {
  const { octokit, calls } = fakeOctokit({
    "actions.listWorkflowRunsForRepo": () => ({ workflow_runs: [listed(3, "demo"), listed(2, "main")] }),
    "actions.listJobsForWorkflowRun": () => ({ jobs: [] }),
  });
  const tools = new GitHubTools({ octokit, ...repo });
  assert.equal((await tools.latestFailedRun({ notBranch: "demo" }))?.id, 2);
  await tools.latestFailedRun({ branch: "demo" });
  assert.equal(calls.filter((c) => c.method === "actions.listWorkflowRunsForRepo")[1]?.params.branch, "demo");
});

test("closeDemoWork closes only old demo pull requests and issues of this repo", async () => {
  const old = "2027-02-10T10:00:00Z";
  const recent = "2027-02-10T11:30:00Z";
  const pr = (number: number, ref: string, created_at: string, full_name = "me/sandbox") => ({ number, created_at, head: { ref, repo: { full_name } } });
  const { octokit, calls } = fakeOctokit({
    "pulls.list": () => [
      pr(1, "demo-revert-aaaa", old),
      pr(2, "demo-revert-bbbb", recent),
      pr(3, "demo-revert-cccc", old, "stranger/sandbox"),
      pr(4, "main", old),
    ],
    "pulls.update": () => ({}),
    "git.deleteRef": () => ({}),
    "issues.listForRepo": () => [
      { number: 5, title: DEMO_ISSUE_TITLE, created_at: old },
      { number: 6, title: DEMO_ISSUE_TITLE, created_at: recent },
      { number: 7, title: "A real issue", created_at: old },
      { number: 8, title: DEMO_ISSUE_TITLE, created_at: old, pull_request: {} },
    ],
    "issues.update": () => ({}),
  });
  await new GitHubTools({ octokit, ...repo }).closeDemoWork("demo", new Date("2027-02-10T11:00:00Z"));
  const did = (method: string) => calls.filter((c) => c.method === method).map((c) => c.params);
  assert.equal(did("pulls.list")[0]?.base, "demo");
  assert.deepEqual(did("pulls.update"), [{ ...repo, pull_number: 1, state: "closed" }]);
  assert.deepEqual(did("git.deleteRef"), [{ ...repo, ref: "heads/demo-revert-aaaa" }]);
  assert.deepEqual(did("issues.update"), [{ ...repo, issue_number: 5, state: "closed" }]);
});
