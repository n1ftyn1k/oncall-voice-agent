import { test } from "vitest";
import assert from "node:assert/strict";
import { conversationRelayTwiml } from "../src/twiml.ts";

test("connects the call to the relay WebSocket with a greeting", () => {
  const xml = conversationRelayTwiml("wss://voice.example.com/relay", "Hi, this is the on-call agent.");
  assert.match(xml, /<Connect><ConversationRelay /);
  assert.match(xml, /url="wss:\/\/voice\.example\.com\/relay"/);
  assert.match(xml, /welcomeGreeting="Hi, this is the on-call agent\."/);
});
