import { test } from "vitest";
import assert from "node:assert/strict";
import { Incidents, failedRunEvent } from "../src/incident.ts";
import type { ChatMessage, Llm } from "../src/llm.ts";

const REPO = "me/sandbox";

const payload = (over: Record<string, unknown> = {}, run: Record<string, unknown> = {}) => ({
  action: "completed",
  repository: { full_name: REPO, default_branch: "main" },
  workflow_run: {
    id: 42, run_attempt: 1, name: "CI", conclusion: "failure", head_branch: "main",
    head_repository: { full_name: REPO }, ...run,
  },
  ...over,
});

test("a failed run on the default branch is worth a call", () => {
  assert.deepEqual(failedRunEvent("workflow_run", payload(), REPO), { runId: 42, attempt: 1, workflow: "CI", branch: "main" });
});

test.each([
  ["a run that passed", "workflow_run", payload({}, { conclusion: "success" })],
  ["a run that only started", "workflow_run", payload({ action: "requested" })],
  ["a run on another branch", "workflow_run", payload({}, { head_branch: "feature" })],
  ["a run from a fork's own main", "workflow_run", payload({}, { head_repository: { full_name: "stranger/sandbox" } })],
  ["another repository", "workflow_run", payload({ repository: { full_name: "me/other", default_branch: "main" } })],
  ["another kind of event", "ping", { zen: "Keep it logically awesome." }],
])("nobody is phoned about %s", (_name, event, body) => {
  assert.equal(failedRunEvent(event, body, REPO), undefined);
});

const run = { runId: 42, attempt: 1, workflow: "CI", branch: "main" };
const failure = { run_id: 42, failed_step: "Run tests", log_excerpt: "5 !== 4" };

const says = (...tokens: string[]): Llm & { asked: ChatMessage[][] } => {
  const asked: ChatMessage[][] = [];
  return {
    asked,
    async *stream(messages) {
      asked.push(structuredClone(messages));
      yield* tokens;
    },
  };
};
const broken: Llm = {
  async *stream() {
    throw new Error("upstream 500");
  },
};

function setup(opts: { llm: Llm; lookUp?: () => Promise<unknown> }) {
  const called: string[] = [];
  const incidents = new Incidents({
    llm: opts.llm,
    lookUp: opts.lookUp ?? (async () => failure),
    briefingPrompt: "BRIEF",
    placeCall: async (id) => void called.push(id),
  });
  return { incidents, called };
}

test("the briefing is written from the failure before the phone rings", async () => {
  const llm = says("The tests ", "failed on main.");
  let briefingWhenCalled: string | undefined;
  const incidents: Incidents = new Incidents({
    llm,
    lookUp: async (id) => ({ ...failure, run_id: id }),
    briefingPrompt: "BRIEF",
    placeCall: async (id) => void (briefingWhenCalled = incidents.get(id)?.briefing),
  });
  await incidents.report(run);

  assert.equal(briefingWhenCalled, "The tests failed on main.");
  assert.deepEqual(llm.asked, [[{ role: "system", content: "BRIEF" }, { role: "user", content: JSON.stringify(failure) }]]);
  assert.deepEqual(incidents.get("42-1")?.failure, failure);
});

test("the engineer is still called with a plain briefing when the model fails", async () => {
  const { incidents, called } = setup({ llm: broken });
  await incidents.report(run);
  assert.deepEqual(called, ["42-1"]);
  assert.match(incidents.get("42-1")?.briefing ?? "", /CI.*failed on main/);
});

test("the engineer is still called when GitHub cannot be read", async () => {
  const llm = says("should not be used");
  const { incidents, called } = setup({ llm, lookUp: async () => Promise.reject(new Error("GitHub 503")) });
  await incidents.report(run);
  assert.deepEqual(called, ["42-1"]);
  assert.match(incidents.get("42-1")?.briefing ?? "", /CI.*failed on main/);
  assert.equal(llm.asked.length, 0, "without the failure the model could only guess");
});

test("a redelivered webhook does not phone twice, but a failed rerun phones again", async () => {
  const { incidents, called } = setup({ llm: says("Broken.") });
  await Promise.all([incidents.report(run), incidents.report(run)]);
  await incidents.report({ ...run, attempt: 2 });
  assert.deepEqual(called, ["42-1", "42-2"]);
});
