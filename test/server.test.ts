import { test, beforeAll, afterAll } from "vitest";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import twilio from "twilio";
import WebSocket from "ws";
import { createApp, type AppConfig } from "../src/server.ts";
import { FakeLlm } from "../src/llm.ts";

const token = "server-test-token";
const config: AppConfig = { authToken: token, publicBaseUrl: "", llm: new FakeLlm(), systemPrompt: "SYS", greeting: "Hi" };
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
