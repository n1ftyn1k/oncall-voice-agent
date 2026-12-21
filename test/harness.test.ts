import { test } from "vitest";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

test("the harness plays a call: greeting, then a streamed reply per line typed", () => {
  const { TWILIO_AUTH_TOKEN: _ignored, ...env } = process.env;
  const run = spawnSync(process.execPath, ["src/harness.ts"], {
    input: "what broke in the build?\nrerun it\n",
    env: { ...env, LLM_PROVIDER: "fake" },
    encoding: "utf8",
    timeout: 20_000,
  });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /agent> Hi, this is your on-call assistant/);
  assert.match(run.stdout, /you> what broke in the build\?\nagent> Fake reply\. You said: what broke in the build\?/);
  assert.match(run.stdout, /you> rerun it\nagent> Fake reply\. You said: rerun it/);
});
