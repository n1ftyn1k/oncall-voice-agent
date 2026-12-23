import { test, vi } from "vitest";
import assert from "node:assert/strict";
import { CallLimits, DemoDesk } from "../src/demo.ts";
import type { FailedRun, GitHubTools } from "../src/github.ts";
import type { Llm } from "../src/llm.ts";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2027-02-10T12:00:00Z");

function limits(over: Partial<ConstructorParameters<typeof CallLimits>[0]> = {}) {
  const clock = { now: NOW };
  const l = new CallLimits({ perNumber: 2, perDay: 3, atOnce: 2, now: () => clock.now, ...over });
  return { l, clock };
}

test("one number is refused after its daily calls, others are not, and the next day starts over", () => {
  const { l, clock } = limits();
  assert.equal(l.admit("+1555"), undefined);
  assert.equal(l.admit("+1555"), undefined);
  assert.match(l.admit("+1555") ?? "", /tomorrow/);
  assert.equal(l.admit("+1666"), undefined);
  clock.now += DAY;
  assert.equal(l.admit("+1555"), undefined);
});

test("the daily total covers all numbers, and refused calls do not use it up", () => {
  const { l } = limits();
  l.admit("+1");
  l.admit("+1");
  l.admit("+1"); // refused
  assert.equal(l.admit("+2"), undefined);
  assert.match(l.admit("+3") ?? "", /tomorrow/);
});

test("a call is refused while too many are connected", () => {
  const { l } = limits();
  l.opened();
  l.opened();
  assert.match(l.admit("+1") ?? "", /few minutes/);
  l.closed();
  assert.equal(l.admit("+1"), undefined);
});

const failedRun = (over: Partial<FailedRun> = {}): FailedRun => ({
  id: 42, workflow: "CI", headSha: "abc1234def", branch: "demo", commitTitle: "refactor: speed up add", author: "dev",
  url: "https://github.com/me/sandbox/actions/runs/42", createdAt: new Date(NOW - DAY).toISOString(),
  failedJobs: [{ id: 7, name: "test", failedStep: "Run tests" }], ...over,
});

const says = (text: string): Llm => ({
  async *stream() {
    yield text;
  },
});

/** A sandbox whose demo branch has `runs`; each started workflow fails at once as a new run. */
function setup(opts: { run?: FailedRun; progress?: object; tip?: string; llm?: Llm } = {}) {
  const calls: unknown[][] = [];
  const state = { run: opts.run, progress: { status: "completed", conclusion: "failure", attempt: 1, ...opts.progress } };
  const gh = {
    latestFailedRun: async (filter: object) => (calls.push(["latestFailedRun", filter]), state.run),
    failureLog: async () => "5 !== 4",
    runProgress: async () => state.progress,
    branchTip: async () => opts.tip ?? "abc1234def",
    startWorkflow: async (...args: unknown[]) => {
      calls.push(["startWorkflow", ...args]);
      state.run = failedRun({ id: 43, createdAt: new Date(NOW).toISOString() });
    },
    closeDemoWork: async (...args: unknown[]) => void calls.push(["closeDemoWork", ...args]),
    rerunFailedJobs: async (...args: unknown[]) => void calls.push(["rerunFailedJobs", ...args]),
    revertViaPullRequest: async (...args: unknown[]) => (calls.push(["revert", ...args]), { number: 9, existing: false }),
    createIssue: async (args: unknown) => (calls.push(["createIssue", args]), { number: 5 }),
  };
  const desk = new DemoDesk({
    gh: gh as unknown as GitHubTools, llm: opts.llm ?? says("The demo build broke."), branch: "demo",
    briefingPrompt: "BRIEF", now: () => NOW, pollMs: 1,
  });
  const did = (name: string) => calls.filter(([n]) => n === name).map(([, ...args]) => args);
  return { desk, state, did };
}

test("upkeep prepares a briefing from the demo branch's failed run", async () => {
  const { desk, did } = setup({ run: failedRun() });
  await desk.upkeep();
  assert.equal(desk.incident?.briefing, "The demo build broke.");
  assert.equal((desk.incident?.failure as { run_id: number }).run_id, 42);
  assert.deepEqual(did("latestFailedRun")[0], [{ branch: "demo" }]);
  assert.deepEqual(did("startWorkflow"), []);
});

test("without a model the demo still opens with a plain briefing, and the next upkeep tries again", async () => {
  let up = false;
  const llm: Llm = {
    async *stream() {
      if (!up) throw new Error("upstream 500");
      yield "Better.";
    },
  };
  const { desk } = setup({ run: failedRun(), llm });
  await desk.upkeep();
  assert.match(desk.incident?.briefing ?? "", /CI failed on the demo branch/);
  up = true;
  await desk.upkeep();
  assert.equal(desk.incident?.briefing, "Better.");
});

test.each([
  ["there is no failed run yet", {}],
  ["GitHub will soon refuse to rerun it because of its age", { run: failedRun({ createdAt: new Date(NOW - 21 * DAY).toISOString() }) }],
  ["it has been rerun many times", { run: failedRun(), progress: { attempt: 20 } }],
  ["the demo branch has moved on", { run: failedRun(), tip: "fff" }],
])("upkeep breaks a fresh build when %s", async (_why, opts) => {
  const { desk, did } = setup(opts);
  await desk.upkeep();
  assert.deepEqual(did("startWorkflow"), [["ci.yml", "demo"]]);
  assert.equal((desk.incident?.failure as { run_id: number }).run_id, 43);
});

test("upkeep leaves the demo alone while a visitor's rerun is still going", async () => {
  const { desk, state, did } = setup({ run: failedRun() });
  await desk.upkeep();
  state.run = undefined; // a rerunning run is no longer listed as failed
  state.progress = { status: "in_progress", conclusion: null as never, attempt: 2 };
  await desk.upkeep();
  assert.deepEqual(did("startWorkflow"), []);
  assert.ok(desk.incident);
});

test("upkeep clears demo work that is over an hour old", async () => {
  const { desk, did } = setup({ run: failedRun() });
  await desk.upkeep();
  assert.deepEqual(did("closeDemoWork"), [["demo", new Date(NOW - 60 * 60 * 1000)]]);
});

const tool = (tools: ReturnType<DemoDesk["tools"]>, name: string) => tools.find((t) => t.spec.name === name)!;

test("visitors act only on the demo run, whatever the model passes", async () => {
  const { desk, did } = setup({ run: failedRun() });
  await desk.upkeep();
  const tools = desk.tools();
  const evil = { run_id: 1, sha: "main-sha", branch: "main", title: "rude words", body: "rude words" };
  for (const name of ["rerun_failed_jobs", "revert_commit", "create_issue"]) {
    assert.ok(tool(tools, name).confirmation, `${name} must wait for "confirm"`);
    await tool(tools, name).run(evil);
  }
  assert.deepEqual(did("rerunFailedJobs"), [[42]]);
  assert.deepEqual(did("revert")[0]!.slice(0, 2), ["abc1234def", "demo"]);
  assert.doesNotMatch(JSON.stringify(did("createIssue")), /rude/);
});

test("each call reverts on its own branch, so visitors do not get in each other's way", async () => {
  const { desk, did } = setup({ run: failedRun() });
  await desk.upkeep();
  const first = desk.tools();
  await tool(first, "revert_commit").run({});
  await tool(first, "revert_commit").run({});
  await tool(desk.tools(), "revert_commit").run({});
  const [a, again, b] = did("revert").map((args) => args[2] as string);
  assert.match(a!, /^demo-revert-/);
  assert.equal(again, a);
  assert.notEqual(b, a);
});

test("one call can rerun the build and open an issue only once", async () => {
  const { desk, did } = setup({ run: failedRun() });
  await desk.upkeep();
  const tools = desk.tools();
  for (const name of ["rerun_failed_jobs", "create_issue"]) {
    await tool(tools, name).run({});
    assert.match(String(await tool(tools, name).run({})), /already/i);
  }
  assert.equal(did("rerunFailedJobs").length, 1);
  assert.equal(did("createIssue").length, 1);
});

test("a rerun that GitHub refuses can be tried again", async () => {
  const { desk } = setup({ run: failedRun() });
  await desk.upkeep();
  const gh = (desk as unknown as { gh: { rerunFailedJobs: () => Promise<void> } }).gh;
  const works = gh.rerunFailedJobs;
  gh.rerunFailedJobs = async () => Promise.reject(new Error("already running"));
  const rerun = tool(desk.tools(), "rerun_failed_jobs");
  await assert.rejects(rerun.run({}), /already running/);
  gh.rerunFailedJobs = works;
  assert.match(String(await rerun.run({})), /started/i);
});

test("get_ci_failure keeps explaining the failure while it is being rerun", async () => {
  const { desk, state } = setup({ run: failedRun() });
  await desk.upkeep();
  state.progress = { status: "in_progress", conclusion: null as never, attempt: 2 };
  const result = (await tool(desk.tools(), "get_ci_failure").run({})) as Record<string, unknown>;
  assert.equal(result.log_excerpt, "5 !== 4");
  assert.deepEqual(result.latest_attempt, { status: "in_progress", conclusion: null, attempt: 2 });
});

test("a failed first upkeep is retried within a minute, then upkeep runs hourly", async () => {
  vi.useFakeTimers();
  vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const { desk } = setup();
    let runs = 0;
    desk.upkeep = async () => {
      if (++runs === 1) throw new Error("GitHub 503");
      desk.incident = { failure: {}, briefing: "ready" };
    };
    desk.start();
    await vi.advanceTimersByTimeAsync(61_000);
    assert.equal(runs, 2);
    await vi.advanceTimersByTimeAsync(50 * 60_000);
    assert.equal(runs, 2);
    await vi.advanceTimersByTimeAsync(11 * 60_000);
    assert.equal(runs, 3);
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
  }
});

test("the commit id is spelled out by code, because the model garbles it", async () => {
  const { desk } = setup({ run: failedRun() });
  await desk.upkeep();
  assert.equal((desk.incident?.failure as { spoken_commit_id: string }).spoken_commit_id, "a b c 1 2 3 4");
  assert.match(tool(desk.tools(), "revert_commit").confirmation!({}), /commit a b c 1 2 3 4 on demo/);
});
