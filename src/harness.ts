// Local stand-in for a phone call: type what the caller says, read what the agent
// would speak. Starts the real server in-process and talks to it exactly the way
// Conversation Relay does (signed handshake, setup, prompt and interrupt messages).
// Add -- --demo to call as a visitor instead of the engineer (needs DEMO_BRANCH).
// Typing while the agent is still replying sends an interrupt first, like barging in.
import { createInterface } from "node:readline";
import type { AddressInfo } from "node:net";
import twilio from "twilio";
import WebSocket from "ws";
import { loadConfig } from "./config.ts";
import { createApp } from "./server.ts";

const config = loadConfig({ TWILIO_AUTH_TOKEN: "local-harness-token", ...process.env });
const server = createApp(config);
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address() as AddressInfo;
config.publicBaseUrl = `http://127.0.0.1:${port}`;

const demo = process.argv.includes("--demo") ? config.demo : undefined;
if (process.argv.includes("--demo") && !demo) throw new Error("--demo needs DEMO_BRANCH.");
await demo?.desk.upkeep();

const relayUrl = `ws://127.0.0.1:${port}/relay${demo ? "/demo" : ""}`;
const ws = new WebSocket(relayUrl, {
  headers: { "x-twilio-signature": twilio.getExpectedTwilioSignature(config.authToken, relayUrl, {}) },
});
await new Promise((resolve, reject) => {
  ws.once("open", resolve);
  ws.once("error", reject);
});

let replying = false;
let heard = "";
let replyDone: () => void = () => {};

ws.on("message", (data) => {
  const msg = JSON.parse(String(data));
  if (msg.type !== "text") return;
  if (!replying) process.stdout.write("agent> ");
  replying = true;
  heard += msg.token;
  process.stdout.write(msg.token);
  if (msg.last) {
    process.stdout.write("\n");
    replying = false;
    heard = "";
    replyDone();
  }
});

const send = (msg: object) => ws.send(JSON.stringify(msg));
send({ type: "setup", callSid: "CA-local-harness", from: "+15550100", direction: "inbound", customParameters: demo ? { incident: "demo" } : {} });
console.log(`agent> ${demo?.desk.incident?.briefing ?? config.greeting}`);
console.log("(type what the caller says; Ctrl-D hangs up)");

const rl = createInterface({ input: process.stdin, terminal: false });
for await (const line of rl) {
  const text = line.trim();
  if (!text) continue;
  if (replying) {
    process.stdout.write(" [interrupted]\n");
    send({ type: "interrupt", utteranceUntilInterrupt: heard, durationUntilInterruptMs: 0 });
    replying = false;
    heard = "";
  }
  console.log(`you> ${text}`);
  const done = new Promise<void>((resolve) => (replyDone = resolve));
  send({ type: "prompt", voicePrompt: text, lang: "en-US", last: true });
  // With piped input, wait for each reply so the transcript reads in order.
  if (!process.stdin.isTTY) await done;
}

ws.close();
server.close();
