import { test } from "vitest";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.ts";

const base = { TWILIO_AUTH_TOKEN: "t", GITHUB_TOKEN: "g", SANDBOX_REPO: "me/sandbox" };

test("the GitHub webhook is off without a webhook secret", () => {
  assert.equal(loadConfig(base).github, undefined);
});

test("a webhook secret turns the GitHub webhook on for the sandbox repo", () => {
  const { github } = loadConfig({ ...base, GITHUB_WEBHOOK_SECRET: "s" });
  assert.equal(github?.webhookSecret, "s");
  assert.equal(github?.repo, "me/sandbox");
});

test("a webhook secret without GitHub access is a setup mistake", () => {
  assert.throws(() => loadConfig({ TWILIO_AUTH_TOKEN: "t", GITHUB_WEBHOOK_SECRET: "s" }), /GITHUB_TOKEN/);
});

test("half-filled outbound call settings are a setup mistake", () => {
  assert.throws(() => loadConfig({ ...base, GITHUB_WEBHOOK_SECRET: "s", ON_CALL_NUMBER: "+15550100" }), /TWILIO_ACCOUNT_SID/);
});

test("demo mode is off without a demo branch, and needs GitHub access", () => {
  assert.equal(loadConfig(base).demo, undefined);
  assert.throws(() => loadConfig({ TWILIO_AUTH_TOKEN: "t", DEMO_BRANCH: "demo" }), /GITHUB_TOKEN/);
});

test("the engineer's number is read for demo mode", () => {
  assert.equal(loadConfig({ ...base, DEMO_BRANCH: "demo", ON_CALL_NUMBER: " +15550100 " }).demo?.engineerNumber, "+15550100");
  assert.equal(loadConfig({ ...base, DEMO_BRANCH: "demo" }).demo?.engineerNumber, undefined);
});
