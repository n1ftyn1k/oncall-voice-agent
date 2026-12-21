// A whole call against a real model and the sandbox repo: ask what broke, ask for a
// revert, confirm it. Opt-in: set LLM_PROVIDER (nebius or anthropic) with its key and
// model, GITHUB_TOKEN and SANDBOX_REPO, then npm run test:live.
// Needs main's tip to be the failing commit. Closes the revert PR and deletes its branch afterwards.
import { afterAll, describe, test } from "vitest";
import assert from "node:assert/strict";
import { Octokit } from "@octokit/rest";
import type { AuditEntry, Tool } from "../src/agent.ts";
import { loadConfig } from "../src/config.ts";
import { RelaySession, type OutgoingMessage } from "../src/relay.ts";

const env = process.env;
const enabled = Boolean(env.LLM_PROVIDER && env.LLM_PROVIDER !== "fake" && env.GITHUB_TOKEN && env.SANDBOX_REPO);

describe.skipIf(!enabled)("a live call: explain, revert, confirm", { timeout: 120_000 }, () => {
  const config = loadConfig({ TWILIO_AUTH_TOKEN: "live-test", AUDIT_LOG: "/dev/null", ...env });
  const used: string[] = [];
  const tools: Tool[] = (config.tools ?? []).map((t) => ({
    ...t,
    run: (args) => {
      used.push(t.spec.name);
      return t.run(args);
    },
  }));
  const audit: AuditEntry[] = [];
  let sent: OutgoingMessage[] = [];
  const session = new RelaySession({
    llm: config.llm,
    systemPrompt: config.systemPrompt,
    send: (m) => sent.push(m),
    tools,
    audit: (e) => audit.push(e),
  });

  void session.handle({ type: "setup", callSid: "CA-live-test", customParameters: {} });

  async function say(text: string): Promise<string> {
    sent = [];
    const started = Date.now();
    let firstTokenMs: number | undefined;
    const send = sent.push.bind(sent);
    sent.push = (...m) => ((firstTokenMs ??= Date.now() - started), send(...m));
    await session.handle({ type: "prompt", voicePrompt: text, last: true });
    const reply = sent.map((m) => m.token).join("");
    console.log(`you> ${text}\nagent> ${reply}\n   (first words after ${firstTokenMs} ms, done after ${Date.now() - started} ms)`);
    return reply;
  }

  afterAll(async () => {
    const [owner = "", repo = ""] = (env.SANDBOX_REPO ?? "").split("/");
    const octokit = new Octokit({ auth: env.GITHUB_TOKEN });
    const { data: prs } = await octokit.rest.pulls.list({ owner, repo, state: "open" });
    for (const pr of prs.filter((p) => p.head.ref.startsWith("revert-"))) {
      await octokit.rest.pulls.update({ owner, repo, pull_number: pr.number, state: "closed" });
      await octokit.rest.git.deleteRef({ owner, repo, ref: `heads/${pr.head.ref}` });
    }
  });

  test("explains the failure from the log", async () => {
    const reply = await say("Hey, what broke in the build?");
    assert.ok(used.includes("get_ci_failure"), "expected the agent to look at the failure");
    assert.ok(reply.length > 0);
  });

  test("asks for confirmation before reverting, and does nothing yet", async () => {
    await say("Revert that commit.");
    assert.deepEqual(audit.map((e) => [e.tool, e.outcome]), [["revert_commit", "awaiting_confirmation"]]);
    assert.ok(!used.includes("revert_commit"));
  });

  test("reverts after the caller says confirm", async () => {
    await say("Confirm.");
    assert.deepEqual(audit.at(-1)?.tool, "revert_commit");
    assert.equal(audit.at(-1)?.outcome, "done", audit.at(-1)?.result);
  });
});
