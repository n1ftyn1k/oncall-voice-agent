import { test } from "vitest";
import assert from "node:assert/strict";
import { conversationRelayTwiml } from "../src/twiml.ts";

test("connects the call to the relay WebSocket with a greeting", () => {
  const xml = conversationRelayTwiml("wss://voice.example.com/relay", "Hi, this is the on-call agent.");
  assert.match(xml, /<Connect><ConversationRelay /);
  assert.match(xml, /url="wss:\/\/voice\.example\.com\/relay"/);
  assert.match(xml, /welcomeGreeting="Hi, this is the on-call agent\."/);
});

test("passes the incident along as a custom parameter", () => {
  const xml = conversationRelayTwiml("wss://voice.example.com/relay", "CI failed.", { incident: "42-1" });
  assert.match(xml, /<Parameter name="incident" value="42-1"\/>/);
});

test("listens for the words that matter, and for keys pressed while the agent talks", () => {
  const xml = conversationRelayTwiml("wss://voice.example.com/relay", "Hi.");
  assert.match(xml, /hints="confirm,revert,rerun,/);
  assert.match(xml, /dtmfDetection="true"/);
  assert.match(xml, /reportInputDuringAgentSpeech="dtmf"/);
  // A key press must not cut off the reply it starts.
  assert.match(xml, /interruptible="speech"/);
});
