import { test, beforeAll, afterAll } from "vitest";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import twilio from "twilio";
import WebSocket from "ws";
import { createApp, type AppConfig } from "../src/server.ts";
import { Incidents } from "../src/incident.ts";
import { FakeLlm } from "../src/llm.ts";

const token = "server-test-token";
const placed: string[] = [];
let callPlaced = () => {};
const incidents = new Incidents({
  llm: { async *stream() { yield "The tests failed on main."; } },
  lookUp: async () => ({ failed_step: "Run tests" }),
  briefingPrompt: "BRIEF",
  placeCall: async (id) => {
    placed.push(id);
    callPlaced();
  },
});
const github = { webhookSecret: "hook-secret", repo: "me/sandbox", incidents };
const config: AppConfig = { authToken: token, publicBaseUrl: "", llm: new FakeLlm(), systemPrompt: "SYS", greeting: "Hi", github };
let server: Server;
let base: string;

beforeAll(async () => {
  server = createApp(config);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  base = `http://127.0.0.1:${port}`;
  // Locally, the URL Twilio would sign is the server's own address.
  config.publicBaseUrl = base;
});

afterAll(() => {
  server.close();
});

const form = (params: Record<string, string>) => new URLSearchParams(params).toString();

test("POST /voice with a valid signature returns Conversation Relay TwiML", async () => {
  const params = { CallSid: "CA1", From: "+15550100" };
  const sig = twilio.getExpectedTwilioSignature(token, `${base}/voice`, params);
  const res = await fetch(`${base}/voice`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": sig },
    body: form(params),
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /text\/xml/);
  assert.match(await res.text(), new RegExp(`url="${base.replace("http", "ws")}/relay"`));
});

test("POST /voice without a valid signature is rejected", async () => {
  const res = await fetch(`${base}/voice`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": "bogus" },
    body: form({ CallSid: "CA1" }),
  });
  assert.equal(res.status, 403);
});

test("GET /health answers without a signature", async () => {
  const res = await fetch(`${base}/health`);
  assert.equal(res.status, 200);
});

test("unknown paths return 404", async () => {
  const res = await fetch(`${base}/nope`);
  assert.equal(res.status, 404);
});

test("an unsigned WebSocket handshake is refused", async () => {
  const ws = new WebSocket(`${base.replace("http", "ws")}/relay`);
  const status = await new Promise<number>((resolve) => {
    ws.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
    ws.on("open", () => resolve(101));
    ws.on("error", () => {});
  });
  assert.equal(status, 401);
});

test("a signed WebSocket session streams a reply to a prompt", async () => {
  const wsUrl = `${base.replace("http", "ws")}/relay`;
  const sig = twilio.getExpectedTwilioSignature(token, wsUrl, {});
  const ws = new WebSocket(wsUrl, { headers: { "x-twilio-signature": sig } });
  await new Promise((resolve, reject) => {
    ws.on("open", resolve);
    ws.on("error", reject);
  });

  const tokens: string[] = [];
  const done = new Promise<void>((resolve) => {
    ws.on("message", (data) => {
      const msg = JSON.parse(String(data));
      if (msg.type !== "text") return;
      tokens.push(msg.token);
      if (msg.last) resolve();
    });
  });
  ws.send(JSON.stringify({ type: "setup", callSid: "CA1", customParameters: {} }));
  ws.send(JSON.stringify({ type: "prompt", voicePrompt: "what broke", lang: "en-US", last: true }));
  await done;
  ws.close();
  assert.ok(tokens.join("").length > 0);
});

const failedRun = {
  action: "completed",
  repository: { full_name: "me/sandbox", default_branch: "main" },
  workflow_run: {
    id: 42, run_attempt: 1, name: "CI", conclusion: "failure", head_branch: "main",
    head_repository: { full_name: "me/sandbox" }, head_commit: { message: "café ☕" },
  },
};

function deliver(payload: object, secret = "hook-secret") {
  const body = JSON.stringify(payload);
  const signature = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
  return fetch(`${base}/github`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-github-event": "workflow_run", "x-hub-signature-256": signature },
    body,
  });
}

function askVoice(path: string) {
  const params = { CallSid: "CA1" };
  const sig = twilio.getExpectedTwilioSignature(token, `${base}${path}`, params);
  return fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": sig },
    body: form(params),
  }).then((r) => r.text());
}

test("a failed build phones the engineer, and the call opens with the briefing", async () => {
  const called = new Promise<void>((resolve) => (callPlaced = resolve));
  const res = await deliver(failedRun);
  assert.equal(res.status, 202);
  await called;
  assert.deepEqual(placed, ["42-1"]);

  const xml = await askVoice("/voice?incident=42-1");
  assert.match(xml, /welcomeGreeting="The tests failed on main\."/);
  assert.match(xml, /<Parameter name="incident" value="42-1"\/>/);
});

test("a call about an incident the server no longer knows gets the normal greeting", async () => {
  const xml = await askVoice("/voice?incident=999-1");
  assert.match(xml, /welcomeGreeting="Hi"/);
  assert.doesNotMatch(xml, /<Parameter/);
});

test("a webhook with a wrong signature is refused and phones nobody", async () => {
  const before = placed.length;
  const res = await deliver({ ...failedRun, workflow_run: { ...failedRun.workflow_run, id: 43 } }, "wrong");
  assert.equal(res.status, 401);
  assert.equal(placed.length, before);
});

test("a webhook about a passing build is accepted and ignored", async () => {
  const before = placed.length;
  const res = await deliver({ ...failedRun, workflow_run: { ...failedRun.workflow_run, id: 44, conclusion: "success" } });
  assert.equal(res.status, 204);
  assert.equal(placed.length, before);
});

test("a signed webhook that is not JSON is refused instead of crashing the server", async () => {
  const body = `payload=${encodeURIComponent(JSON.stringify(failedRun))}`;
  const signature = `sha256=${createHmac("sha256", "hook-secret").update(body).digest("hex")}`;
  const res = await fetch(`${base}/github`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "x-github-event": "workflow_run", "x-hub-signature-256": signature },
    body,
    signal: AbortSignal.timeout(1000),
  });
  assert.equal(res.status, 415);
});
