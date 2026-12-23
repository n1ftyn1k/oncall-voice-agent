import { test } from "vitest";
import assert from "node:assert/strict";
import twilio from "twilio";
import { isValidGitHubRequest, isValidTwilioRequest } from "../src/signature.ts";

const token = "test-auth-token";
const url = "https://voice.example.com/voice";
const params = { CallSid: "CA123", From: "+15550100" };

test("accepts a request signed by Twilio", () => {
  const sig = twilio.getExpectedTwilioSignature(token, url, params);
  assert.equal(isValidTwilioRequest(token, sig, url, params), true);
});

test("rejects a tampered body", () => {
  const sig = twilio.getExpectedTwilioSignature(token, url, params);
  assert.equal(isValidTwilioRequest(token, sig, url, { ...params, From: "+15550199" }), false);
});

test("rejects a signature made with another token", () => {
  const sig = twilio.getExpectedTwilioSignature("other-token", url, params);
  assert.equal(isValidTwilioRequest(token, sig, url, params), false);
});

test("rejects a missing signature header", () => {
  assert.equal(isValidTwilioRequest(token, undefined, url, params), false);
});

test("accepts a signed WebSocket handshake (URL only, no params)", () => {
  const wsUrl = "wss://voice.example.com/relay";
  const sig = twilio.getExpectedTwilioSignature(token, wsUrl, {});
  assert.equal(isValidTwilioRequest(token, sig, wsUrl, {}), true);
});

// Example values from https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries
const gitHubSecret = "It's a Secret to Everybody";
const gitHubBody = Buffer.from("Hello, World!");
const gitHubSignature = "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17";

test("accepts a webhook signed by GitHub", () => {
  assert.equal(isValidGitHubRequest(gitHubSecret, gitHubSignature, gitHubBody), true);
});

test("rejects a GitHub webhook that is tampered with, unsigned or badly signed", () => {
  assert.equal(isValidGitHubRequest(gitHubSecret, gitHubSignature, Buffer.from("Hello, World?")), false);
  assert.equal(isValidGitHubRequest(gitHubSecret, undefined, gitHubBody), false);
  assert.equal(isValidGitHubRequest(gitHubSecret, "sha256=short", gitHubBody), false);
});
