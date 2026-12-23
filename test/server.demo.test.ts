import { afterEach, test } from "vitest";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import twilio from "twilio";
import WebSocket from "ws";
import { CallLimits } from "../src/demo.ts";
import type { ChatMessage, Llm, ToolSpec } from "../src/llm.ts";
import { createApp, type AppConfig } from "../src/server.ts";
import type { Tool } from "../src/agent.ts";

const token = "demo-test-token";
const ENGINEER = "+15550100";
const VISITOR = "+15550199";
const named = (name: string): Tool => ({ spec: { name, description: "", parameters: {} }, run: async () => "ok" });

let server: Server | undefined;
afterEach(() => void server?.close());

async function start(over: Partial<NonNullable<AppConfig["demo"]>> = {}) {
  const asked: { messages: ChatMessage[]; tools: string[] }[] = [];
  const llm: Llm = {
    async *stream(messages: ChatMessage[], _signal: AbortSignal, tools?: ToolSpec[]) {
      asked.push({ messages: structuredClone(messages), tools: (tools ?? []).map((t) => t.name) });
      yield "ok";
    },
  };
  const config: AppConfig = {
    authToken: token, publicBaseUrl: "", llm, systemPrompt: "ENGINEER", greeting: "Hi", tools: [named("engineer_tool")],
    demo: {
      engineerNumber: ENGINEER,
      desk: { incident: { failure: { run_id: 42 }, briefing: "The demo build broke." }, tools: () => [named("demo_tool")] },
      limits: new CallLimits({ perNumber: 1, perDay: 10, atOnce: 10 }),
      systemPrompt: "DEMO",
      maxSeconds: 60,
      ...over,
    },
  };
  server = createApp(config);
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  config.publicBaseUrl = base;

  const voice = async (params: Record<string, string>) => {
    const sig = twilio.getExpectedTwilioSignature(token, `${base}/voice`, params);
    const res = await fetch(`${base}/voice`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": sig },
      body: new URLSearchParams(params).toString(),
    });
    return res.text();
  };
  const connect = async (path: string, sign = true) => {
    const url = `${base.replace("http", "ws")}${path}`;
    const ws = new WebSocket(url, { headers: sign ? { "x-twilio-signature": twilio.getExpectedTwilioSignature(token, url, {}) } : {} });
    const messages: { type: string; last?: boolean }[] = [];
    ws.on("message", (d) => messages.push(JSON.parse(String(d))));
    await new Promise((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    });
    return { ws, messages };
  };
  return { voice, connect, asked, config };
}

const until = async (ready: () => boolean) => {
  for (let i = 0; i < 200 && !ready(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(ready(), "timed out");
};

test("an unknown caller gets the demo: its briefing, its relay path and a goodbye", async () => {
  const xml = await (await start()).voice({ CallSid: "CA1", From: VISITOR, To: "+15550111" });
  assert.match(xml, /url="ws:[^"]+\/relay\/demo"/);
  assert.match(xml, /welcomeGreeting="The demo build broke\."/);
  assert.match(xml, /<\/Connect><Say>[^<]*Goodbye/);
});

test("the engineer gets the full line, calling in or being called, without limits", async () => {
  const { voice } = await start();
  for (const params of [{ From: ENGINEER, To: "+15550111" }, { From: "+15550111", To: ENGINEER }, { From: ENGINEER, To: "+15550111" }]) {
    const xml = await voice({ CallSid: "CA1", ...params });
    assert.match(xml, /url="ws:[^"]+\/relay"/);
    assert.match(xml, /welcomeGreeting="Hi"/);
  }
});

test("with no engineer number set, everyone gets the demo, even a caller without a number", async () => {
  const { voice } = await start({ engineerNumber: undefined });
  assert.match(await voice({ CallSid: "CA1" }), /\/relay\/demo"/);
});

test("a visitor over the limit hears why and is never connected", async () => {
  const { voice } = await start();
  await voice({ CallSid: "CA1", From: VISITOR });
  const xml = await voice({ CallSid: "CA2", From: VISITOR });
  assert.match(xml, /<Say>[^<]*tomorrow[^<]*<\/Say><Hangup\/>/);
  assert.doesNotMatch(xml, /ConversationRelay/);
});

test("before the broken build is ready, visitors are asked to call back", async () => {
  const { voice } = await start({ desk: { incident: undefined, tools: () => [] } });
  const xml = await voice({ CallSid: "CA1", From: VISITOR });
  assert.match(xml, /<Say>[^<]*few minutes/);
  assert.doesNotMatch(xml, /ConversationRelay/);
});

test("a demo call uses only the demo tools and prompt, and knows the failure", async () => {
  const { connect, asked } = await start();
  const { ws, messages } = await connect("/relay/demo");
  ws.send(JSON.stringify({ type: "setup", callSid: "CA1", customParameters: { incident: "demo" } }));
  ws.send(JSON.stringify({ type: "prompt", voicePrompt: "what broke", last: true }));
  await until(() => messages.some((m) => m.last));
  ws.close();
  assert.deepEqual(asked[0]?.tools, ["demo_tool"]);
  assert.match(asked[0]!.messages[0]!.content, /^DEMO\n[\s\S]*"run_id":42/);
});

test("the demo relay also refuses an unsigned handshake", async () => {
  const { connect } = await start();
  await assert.rejects(connect("/relay/demo", false), /401/);
});

test("a demo call is ended at the time limit, the engineer's is not", async () => {
  const { connect } = await start({ maxSeconds: 0.05 });
  const demo = await connect("/relay/demo");
  const engineer = await connect("/relay");
  await until(() => demo.messages.some((m) => m.type === "end"));
  assert.deepEqual(engineer.messages, []);
  demo.ws.close();
  engineer.ws.close();
});

test("a finished demo call frees its place", async () => {
  const { connect, voice } = await start({ limits: new CallLimits({ perNumber: 9, perDay: 9, atOnce: 1 }) });
  const { ws } = await connect("/relay/demo");
  assert.match(await voice({ From: VISITOR }), /few minutes/);
  ws.close();
  await new Promise((r) => ws.once("close", r));
  assert.match(await voice({ From: VISITOR }), /ConversationRelay/);
});
