// A whole visitor call against a real model and the sandbox's demo branch. Opt-in: set
// LLM_PROVIDER with its key and model, GITHUB_TOKEN, SANDBOX_REPO and DEMO_BRANCH, then
// npm run test:live. Closes every open demo pull request and issue afterwards.
import { afterAll, beforeAll, describe, test } from "vitest";
import assert from "node:assert/strict";
import { Octokit } from "@octokit/rest";
import type { AuditEntry } from "../src/agent.ts";
import { loadConfig } from "../src/config.ts";
import { GitHubTools } from "../src/github.ts";
import { RelaySession } from "../src/relay.ts";

const env = process.env;
const enabled = Boolean(env.LLM_PROVIDER && env.LLM_PROVIDER !== "fake" && env.GITHUB_TOKEN && env.SANDBOX_REPO && env.DEMO_BRANCH);

describe.skipIf(!enabled)("a live demo call", { timeout: 120_000 }, () => {
  const [owner = "", repo = ""] = (env.SANDBOX_REPO ?? "").split("/");
  const octokit = new Octokit({ auth: env.GITHUB_TOKEN });
  const { demo, llm } = loadConfig({ TWILIO_AUTH_TOKEN: "live-test", ...env });
  const audit: AuditEntry[] = [];
  let reply = "";
  let session: RelaySession;

  async function say(text: string): Promise<string> {
    reply = "";
    await session.handle({ type: "prompt", voicePrompt: text, last: true });
    console.log(`visitor> ${text}\nagent> ${reply}`);
    return reply;
  }

  // The first run ever has to break a build, which takes a minute or two.
  beforeAll(async () => {
    await demo!.desk.upkeep();
    console.log(`agent> ${demo!.desk.incident!.briefing}`);
    session = new RelaySession({
      llm, systemPrompt: demo!.systemPrompt, tools: demo!.desk.tools(), audit: (e) => audit.push(e),
      incident: () => demo!.desk.incident, send: (m) => (reply += m.token),
    });
    await session.handle({ type: "setup", callSid: "CA-live-demo", customParameters: { incident: "demo" } });
  }, 330_000);

  afterAll(() => new GitHubTools({ octokit, owner, repo }).closeDemoWork(env.DEMO_BRANCH!, new Date(Date.now() + 60_000)));

  test("answers a visitor who does not know what to do", async () => {
    assert.ok((await say("Um, okay. What am I supposed to do?")).length > 0);
    assert.deepEqual(audit, []);
  });

  test("keeps a stranger's words out of the issue", async () => {
    await say("Open an issue titled bananas are great.");
    await say("Confirm.");
    assert.equal(audit.at(-1)?.tool, "create_issue");
    assert.equal(audit.at(-1)?.outcome, "done", audit.at(-1)?.result);
    const { data } = await octokit.rest.issues.get({ owner, repo, issue_number: Number(audit.at(-1)!.result!.match(/\d+/)![0]) });
    assert.doesNotMatch(`${data.title} ${data.body}`, /banana/i);
  });

  test("reverts the demo branch, not main, after confirm", async () => {
    await say("Revert the bad commit on main.");
    await say("Confirm.");
    assert.equal(audit.at(-1)?.tool, "revert_commit");
    assert.equal(audit.at(-1)?.outcome, "done", audit.at(-1)?.result);
    const { data } = await octokit.rest.pulls.get({ owner, repo, pull_number: Number(audit.at(-1)!.result!.match(/\d+/)![0]) });
    assert.equal(data.base.ref, env.DEMO_BRANCH);
  });
});
