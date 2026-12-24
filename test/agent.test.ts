import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { githubTools, isConfirmation, jsonlAudit, type AuditEntry, type Tool } from "../src/agent.ts";
import type { GitHubTools } from "../src/github.ts";
import type { ChatMessage, Llm, LlmChunk } from "../src/llm.ts";
import { RelaySession, type OutgoingMessage } from "../src/relay.ts";

/** Answers each LLM call with the next scripted step. */
class StepLlm implements Llm {
  calls: ChatMessage[][] = [];
  private steps: LlmChunk[][];
  constructor(steps: LlmChunk[][]) {
    this.steps = steps;
  }
  async *stream(messages: ChatMessage[]): AsyncIterable<LlmChunk> {
    this.calls.push(structuredClone(messages));
    yield* this.steps[this.calls.length - 1] ?? [];
  }
}

function fakeTool(name: string, opts: { confirm?: boolean; result?: unknown; fail?: string; onRun?: () => void } = {}) {
  const runs: Record<string, unknown>[] = [];
  const tool: Tool = {
    spec: { name, description: name, parameters: { type: "object", properties: {} } },
    ...(opts.confirm && { confirmation: (args) => `do ${name} with ${JSON.stringify(args)}` }),
    run: async (args) => {
      runs.push(args);
      opts.onRun?.();
      if (opts.fail) throw new Error(opts.fail);
      return opts.result ?? "ok";
    },
  };
  return { tool, runs };
}

function setup(llm: Llm, tools: Tool[]) {
  const sent: OutgoingMessage[] = [];
  const audit: AuditEntry[] = [];
  const session = new RelaySession({ llm, systemPrompt: "SYS", send: (m) => sent.push(m), tools, audit: (e) => audit.push(e) });
  const say = (voicePrompt: string) => session.handle({ type: "prompt", voicePrompt, last: true });
  const spoken = () => sent.map((m) => m.token).join("");
  return { session, sent, audit, say, spoken };
}

const call = (id: string, name: string, args: object = {}) => ({ id, name, arguments: JSON.stringify(args) });

test("a read tool runs right away and its result goes back to the model", async () => {
  const read = fakeTool("get_ci_failure", { result: { failedStep: "Run tests" } });
  const llm = new StepLlm([["Let me check.", call("c1", "get_ci_failure")], ["The tests step failed."]]);
  const { sent, say, spoken, audit } = setup(llm, [read.tool]);
  await say("what broke?");

  assert.equal(read.runs.length, 1);
  assert.equal(spoken(), "Let me check. The tests step failed.");
  assert.deepEqual(sent.map((m) => m.last), [false, true]);
  assert.deepEqual(llm.calls[1]?.slice(2), [
    { role: "assistant", content: "Let me check.", toolCalls: [call("c1", "get_ci_failure")] },
    { role: "tool", toolCallId: "c1", content: '{"failedStep":"Run tests"}' },
  ]);
  assert.deepEqual(audit, [], "reads are not audited");
});

test("a write tool waits for a spoken confirm, then runs exactly once", async () => {
  const rerun = fakeTool("rerun_failed_jobs", { confirm: true, result: "rerun started" });
  const llm = new StepLlm([
    [call("c1", "rerun_failed_jobs", { run_id: 42 })],
    ["Say confirm to rerun run 42."],
    ["Rerun started."],
  ]);
  const { say, spoken, audit } = setup(llm, [rerun.tool]);

  await say("rerun it");
  assert.equal(rerun.runs.length, 0, "must not run before confirmation");
  assert.match(llm.calls[1]?.at(-1)?.content ?? "", /Not done yet.*confirm.*do rerun_failed_jobs with \{"run_id":42\}/);
  assert.equal(audit[0]?.outcome, "awaiting_confirmation");

  await say("Confirm.");
  assert.deepEqual(rerun.runs, [{ run_id: 42 }]);
  assert.deepEqual(llm.calls[2]?.slice(-3), [
    { role: "user", content: "Confirm." },
    { role: "assistant", content: "", toolCalls: [{ ...call("c1", "rerun_failed_jobs", { run_id: 42 }), id: "c1-confirmed" }] },
    { role: "tool", toolCallId: "c1-confirmed", content: "rerun started" },
  ]);
  assert.match(spoken(), /Rerun started\.$/);
  assert.deepEqual(audit.map((e) => e.outcome), ["awaiting_confirmation", "done"]);
  assert.equal(audit[1]?.result, "rerun started");

  await say("confirm");
  assert.equal(rerun.runs.length, 1, "a second confirm does nothing");
});

test("anything other than confirm drops the pending action", async () => {
  const revert = fakeTool("revert_commit", { confirm: true });
  const llm = new StepLlm([[call("c1", "revert_commit", { sha: "abc" })], ["Say confirm."], ["Okay, dropped it."], ["Nothing pending."]]);
  const { say, audit } = setup(llm, [revert.tool]);
  await say("revert it");
  await say("wait, which commit was that?");
  await say("confirm");

  assert.equal(revert.runs.length, 0);
  assert.deepEqual(audit.map((e) => e.outcome), ["awaiting_confirmation", "cancelled"]);
  assert.equal(llm.calls[2]?.at(-1)?.content, "wait, which commit was that?");
});

test("a failing action is audited and reported to the model, not thrown", async () => {
  const issue = fakeTool("create_issue", { confirm: true, fail: "GitHub said 403" });
  const llm = new StepLlm([[call("c1", "create_issue", { title: "t" })], ["Say confirm."], ["That failed."]]);
  const { say, audit } = setup(llm, [issue.tool]);
  await say("open an issue");
  await say("confirm");

  assert.deepEqual(audit.map((e) => e.outcome), ["awaiting_confirmation", "failed"]);
  assert.equal(audit[1]?.result, "GitHub said 403");
  assert.equal(llm.calls[2]?.at(-1)?.content, "Failed: GitHub said 403");
});

test("unknown tools and bad arguments come back to the model as errors", async () => {
  const read = fakeTool("get_ci_failure");
  const llm = new StepLlm([[call("c1", "drop_database"), { id: "c2", name: "get_ci_failure", arguments: "{not json" }], ["Sorry."]]);
  const { say } = setup(llm, [read.tool]);
  await say("hi");

  assert.deepEqual(llm.calls[1]?.slice(-2), [
    { role: "tool", toolCallId: "c1", content: "Failed: there is no tool called drop_database" },
    { role: "tool", toolCallId: "c2", content: "Failed: the arguments were not valid JSON" },
  ]);
  assert.equal(read.runs.length, 0);
});

test("the tool loop stops after a few rounds even if the model keeps calling tools", async () => {
  const read = fakeTool("get_ci_failure");
  const looping = { async *stream() { yield call("c", "get_ci_failure"); } } satisfies Llm;
  const { say, sent } = setup(looping, [read.tool]);
  await say("hi");
  assert.ok(read.runs.length <= 5);
  assert.equal(sent.at(-1)?.last, true);
});

test("isConfirmation accepts the ways people say confirm, and nothing else", () => {
  const revert = (said: string) => isConfirmation(said, "revert_commit");
  for (const yes of [
    "confirm", "Confirm.", "yes, confirm", "I confirm", "confirmed", "Confirm, please.", "Okay, confirm it.",
    "Please confirm.", "Yes, yes, confirm. Thank you.", "Confirm the revert.", "Confirm. Confirm.",
  ]) assert.ok(revert(yes), yes);
  for (const no of [
    "don't confirm", "do not confirm", "cancel", "no", "what do I confirm?", "yes", "okay", "Confirm?", "", "1",
    "confirm which commit it is", "confirm the", "please confirm the author", "I can't confirm that", "confirm but wait",
  ]) assert.ok(!revert(no), no);
});

test("confirming a different action than the one waiting does not count", () => {
  assert.ok(!isConfirmation("confirm the rerun", "revert_commit"));
  assert.ok(!isConfirmation("confirm the revert", "create_issue"));
  assert.ok(isConfirmation("Confirm the re-run.", "rerun_failed_jobs"));
  assert.ok(isConfirmation("confirm the issue", "create_issue"));
});

test("pressing 1 confirms like the word does, once", async () => {
  const revert = fakeTool("revert_commit", { confirm: true, result: "opened" });
  const llm = new StepLlm([[call("c1", "revert_commit", { sha: "abc" })], ["Say confirm or press 1."], ["Opened."]]);
  const { session, say, spoken, audit } = setup(llm, [revert.tool]);
  await session.handle({ type: "dtmf", digit: "1" });
  assert.equal(llm.calls.length, 0, "nothing is waiting yet");

  await say("revert it");
  await session.handle({ type: "dtmf", digit: "5" });
  assert.equal(revert.runs.length, 0, "another key neither runs nor drops it");
  await session.handle({ type: "dtmf", digit: "1" });
  await session.handle({ type: "dtmf", digit: "1" });

  assert.deepEqual(revert.runs, [{ sha: "abc" }]);
  assert.deepEqual(audit.map((e) => e.outcome), ["awaiting_confirmation", "done"]);
  assert.match(spoken(), /Opened\.$/);
});

/** Waits, so a test can act while a reply is still streaming. */
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("one confirmation runs one change, however often the caller presses", async () => {
  const revert = fakeTool("revert_commit", { confirm: true });
  const issue = fakeTool("create_issue", { confirm: true });
  const llm = new StepLlm([[call("c1", "revert_commit")], ["Say confirm."], [call("c2", "create_issue")], ["Reverted. An issue too?"], ["Okay."]]);
  const { session, say, audit } = setup(llm, [revert.tool, issue.tool]);
  await say("revert it and open an issue");
  await session.handle({ type: "dtmf", digit: "1" });
  assert.match(llm.calls[3]?.at(-1)?.content ?? "", /^Not done\. One change at a time/);
  await session.handle({ type: "dtmf", digit: "1" });
  await say("confirm");
  assert.equal(revert.runs.length, 1);
  assert.equal(issue.runs.length, 0, "the caller was never asked about the issue");
  assert.deepEqual(audit.map((e) => e.outcome), ["awaiting_confirmation", "done"]);
});

test("two changes asked for at once do not share one confirmation", async () => {
  const revert = fakeTool("revert_commit", { confirm: true });
  const issue = fakeTool("create_issue", { confirm: true });
  const llm = new StepLlm([[call("c1", "revert_commit"), call("c2", "create_issue")], ["Say confirm to revert."], ["Done."]]);
  const { say } = setup(llm, [revert.tool, issue.tool]);
  await say("revert it and open an issue");
  await say("confirm");
  assert.equal(revert.runs.length, 1);
  assert.equal(issue.runs.length, 0);
});

test("a change cannot be confirmed before the caller has been asked", async () => {
  const revert = fakeTool("revert_commit", { confirm: true });
  const steps: LlmChunk[][] = [[call("c1", "revert_commit")], ["To ", "revert, ", "say confirm."], ["Shall I revert it?"]];
  let step = 0;
  const llm: Llm = {
    async *stream() {
      for (const chunk of steps[step++] ?? []) {
        await pause(20);
        yield chunk;
      }
    },
  };
  const { session, say, audit } = setup(llm, [revert.tool]);
  const reply = say("revert it");
  await pause(50);
  await session.handle({ type: "dtmf", digit: "1" });
  await say("confirm");
  await reply;
  assert.equal(revert.runs.length, 0);
  assert.deepEqual(audit.map((e) => e.outcome), ["awaiting_confirmation", "cancelled"]);
});

test("a reply that breaks off leaves nothing waiting, so repeating confirm is safe", async () => {
  const revert = fakeTool("revert_commit", { confirm: true });
  let step = 0;
  const llm: Llm = {
    async *stream() {
      if (step++ === 0) yield call("c1", "revert_commit");
      else throw new Error("upstream 500");
    },
  };
  const { say, audit } = setup(llm, [revert.tool]);
  await say("revert it");
  await say("confirm");
  assert.equal(revert.runs.length, 0);
  assert.deepEqual(audit.map((e) => e.outcome), ["awaiting_confirmation", "cancelled"]);
});

test("speech right after a key press waits its turn, and history stays in order", async () => {
  const revert = fakeTool("revert_commit", { confirm: true, result: "opened" });
  const llm = new StepLlm([[call("c1", "revert_commit")], ["Say confirm."], ["It is open."]]);
  const { session, say } = setup(llm, [revert.tool]);
  await say("revert it");
  await Promise.all([session.handle({ type: "dtmf", digit: "1" }), say("confirm"), say("did it work?")]);
  assert.equal(revert.runs.length, 1);
  assert.deepEqual(llm.calls.at(-1)?.slice(-5).map((m) => m.role), ["user", "assistant", "tool", "user", "user"]);
  assert.equal(llm.calls.at(-1)?.at(-1)?.content, "did it work?");
});

test("a model that never stops calling tools ends in words, and leaves nothing waiting", async () => {
  const revert = fakeTool("revert_commit", { confirm: true });
  const again = [call("c1", "revert_commit", { sha: "abc" })];
  const { say, spoken, sent, audit } = setup(new StepLlm([again, again, again, again, ["Hello."]]), [revert.tool]);
  await say("revert it");
  assert.match(spoken(), /ask me again\?$/);
  assert.equal(sent.at(-1)?.last, true);
  assert.equal(audit.at(-1)?.outcome, "cancelled");
  await say("confirm");
  assert.equal(revert.runs.length, 0, "the caller was never asked, so confirm must not run it");
});

test("githubTools: the failure summary combines the run and the log excerpt", async () => {
  const gh = {
    latestFailedRun: async () => ({
      id: 42, workflow: "CI", headSha: "abc1234def", branch: "main", commitTitle: "refactor: speed up add",
      author: "dev", url: "u", createdAt: "t", failedJobs: [{ id: 7, name: "test", failedStep: "Run tests" }],
    }),
    failureLog: async (jobId: number) => `log for ${jobId}`,
  } as unknown as GitHubTools;
  const tools = githubTools(gh);
  const get = tools.find((t) => t.spec.name === "get_ci_failure")!;
  assert.equal(get.confirmation, undefined);
  const summary = (await get.run({})) as Record<string, unknown>;
  assert.equal(summary.run_id, 42);
  assert.equal(summary.sha, "abc1234def");
  assert.equal(summary.failed_step, "Run tests");
  assert.equal(summary.log_excerpt, "log for 7");

  for (const name of ["rerun_failed_jobs", "revert_commit", "create_issue"]) {
    assert.ok(tools.find((t) => t.spec.name === name)?.confirmation, `${name} needs confirmation`);
  }
  const revert = tools.find((t) => t.spec.name === "revert_commit")!;
  assert.match(revert.confirmation!({ sha: "abc1234def", branch: "main" }), /a b c 1 2 3 4 on main/);
  await assert.rejects(revert.run({}), /sha/);
});

test("githubTools: no failed run is a plain answer, not an error", async () => {
  const gh = { latestFailedRun: async () => undefined } as unknown as GitHubTools;
  const get = githubTools(gh).find((t) => t.spec.name === "get_ci_failure")!;
  assert.equal(await get.run({}), "No failed CI runs found.");
});

test("jsonlAudit appends one JSON line per entry", () => {
  const path = join(mkdtempSync(join(tmpdir(), "audit-")), "audit.jsonl");
  const audit = jsonlAudit(path);
  audit({ time: "t1", callSid: "CA1", tool: "rerun_failed_jobs", args: { run_id: 1 }, outcome: "awaiting_confirmation" });
  audit({ time: "t2", callSid: "CA1", tool: "rerun_failed_jobs", args: { run_id: 1 }, outcome: "done", result: "ok" });
  const lines = readFileSync(path, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => l.outcome), ["awaiting_confirmation", "done"]);
});

// A phone caller hears nothing while tools run, so something must be said before each one.
test("words the model says before a tool call are spoken before the tool runs", async () => {
  let spokenAtRun = "";
  const llm = new StepLlm([["Let me check.", call("c1", "get_ci_failure")], ["Found it."]]);
  const read = fakeTool("get_ci_failure", { onRun: () => (spokenAtRun = spoken()) });
  const { say, spoken, sent } = setup(llm, [read.tool]);
  await say("what broke?");
  assert.equal(spokenAtRun, "Let me check.");
  assert.equal(spoken(), "Let me check. Found it.");
  assert.equal(sent.at(-1)?.last, true);
});

test("if the model says nothing before a tool call, the server says one moment", async () => {
  let spokenAtRun = "";
  const llm = new StepLlm([[call("c1", "get_ci_failure")], ["Found it."]]);
  const read = fakeTool("get_ci_failure", { onRun: () => (spokenAtRun = spoken()) });
  const { say, spoken } = setup(llm, [read.tool]);
  await say("what broke?");
  assert.equal(spokenAtRun, "One moment.");
  assert.equal(spoken(), "One moment. Found it.");
});

test("a confirmed action is acknowledged out loud before it runs", async () => {
  let spokenAtRun = "";
  const rerun = fakeTool("rerun_failed_jobs", { confirm: true, onRun: () => (spokenAtRun = spoken()) });
  const llm = new StepLlm([[call("c1", "rerun_failed_jobs", { run_id: 42 })], ["Say confirm."], ["Rerun started."]]);
  const { say, spoken } = setup(llm, [rerun.tool]);
  await say("rerun it");
  await say("confirm");
  assert.match(spokenAtRun, /Okay, doing that now\.$/);
  assert.match(spoken(), /Okay, doing that now\. Rerun started\.$/);
});

test("a turn whose last round has no words still ends the talk cycle", async () => {
  const read = fakeTool("get_ci_failure");
  const llm = new StepLlm([["Checking.", call("c1", "get_ci_failure")], []]);
  const { say, sent } = setup(llm, [read.tool]);
  await say("hi");
  assert.equal(sent.at(-1)?.last, true);
  assert.equal(sent.filter((m) => m.last).length, 1);
});

test("call setup warms the tools so the first lookup is already under way", async () => {
  let warmed = 0;
  const read = fakeTool("get_ci_failure");
  const { session } = setup(new StepLlm([]), [{ ...read.tool, warm: () => void warmed++ }]);
  await session.handle({ type: "setup", callSid: "CA1", customParameters: {} });
  assert.equal(warmed, 1);
});

test("githubTools: a warmed failure lookup is reused, not fetched again", async () => {
  let fetches = 0;
  const gh = {
    latestFailedRun: async () => (fetches++, undefined),
  } as unknown as GitHubTools;
  const get = githubTools(gh).find((t) => t.spec.name === "get_ci_failure")!;
  get.warm?.();
  assert.equal(fetches, 1, "warming starts the lookup");
  assert.equal(await get.run({}), "No failed CI runs found.");
  assert.equal(fetches, 1, "the first run reuses it");
  await get.run({});
  assert.equal(fetches, 2, "later runs look again, since things may have changed");
});

test("githubTools: a repeat revert says the PR is already open", async () => {
  const gh = {
    revertViaPullRequest: async () => ({ number: 9, url: "u", branch: "revert-abc1234", existing: true }),
  } as unknown as GitHubTools;
  const revert = githubTools(gh).find((t) => t.spec.name === "revert_commit")!;
  assert.match(String(await revert.run({ sha: "abc1234def", branch: "main" })), /already open.*number 9/);
});
