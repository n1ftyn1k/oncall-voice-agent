import { test } from "vitest";
import assert from "node:assert/strict";
import { RelaySession, type OutgoingMessage } from "../src/relay.ts";
import type { ChatMessage, Llm } from "../src/llm.ts";

class ScriptedLlm implements Llm {
  calls: ChatMessage[][] = [];
  private tokens: string[];
  private delayMs: number;
  constructor(tokens: string[], delayMs = 0) {
    this.tokens = tokens;
    this.delayMs = delayMs;
  }
  async *stream(messages: ChatMessage[], signal: AbortSignal): AsyncIterable<string> {
    this.calls.push(structuredClone(messages));
    for (const t of this.tokens) {
      if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
      if (signal.aborted) return;
      yield t;
    }
  }
}

function setup(llm: Llm) {
  const sent: OutgoingMessage[] = [];
  const session = new RelaySession({ llm, systemPrompt: "SYS", send: (m) => sent.push(m) });
  return { session, sent };
}

test("streams LLM tokens back as text messages; the final token carries last=true", async () => {
  const llm = new ScriptedLlm(["The build ", "failed ", "on tests."]);
  const { session, sent } = setup(llm);
  await session.handle({ type: "setup", callSid: "CA1", customParameters: {} });
  await session.handle({ type: "prompt", voicePrompt: "What broke?", lang: "en-US", last: true });

  assert.deepEqual(sent, [
    { type: "text", token: "The build ", last: false },
    { type: "text", token: "failed ", last: false },
    { type: "text", token: "on tests.", last: true },
  ]);
  assert.deepEqual(llm.calls[0], [
    { role: "system", content: "SYS" },
    { role: "user", content: "What broke?" },
  ]);
});

test("keeps conversation history across turns", async () => {
  const llm = new ScriptedLlm(["ok"]);
  const { session } = setup(llm);
  await session.handle({ type: "prompt", voicePrompt: "first", last: true });
  await session.handle({ type: "prompt", voicePrompt: "second", last: true });
  assert.deepEqual(llm.calls[1], [
    { role: "system", content: "SYS" },
    { role: "user", content: "first" },
    { role: "assistant", content: "ok" },
    { role: "user", content: "second" },
  ]);
});

test("ignores partial prompts (last=false)", async () => {
  const llm = new ScriptedLlm(["ok"]);
  const { session, sent } = setup(llm);
  await session.handle({ type: "prompt", voicePrompt: "half a sent", last: false });
  assert.equal(llm.calls.length, 0);
  assert.equal(sent.length, 0);
});

test("an interrupt stops the reply and keeps only what the caller heard", async () => {
  const llm = new ScriptedLlm(["one ", "two ", "three ", "four"], 20);
  const { session, sent } = setup(llm);
  const reply = session.handle({ type: "prompt", voicePrompt: "count", last: true });
  await new Promise((r) => setTimeout(r, 50));
  await session.handle({ type: "interrupt", utteranceUntilInterrupt: "one", durationUntilInterruptMs: 300 });
  await reply;

  assert.ok(sent.length < 5, `expected the stream to stop early, got ${sent.length} messages`);
  assert.ok(!sent.some((m) => m.type === "text" && m.last), "no closing token after an interrupt");

  await session.handle({ type: "prompt", voicePrompt: "stop", last: true });
  assert.deepEqual(llm.calls[1]?.slice(1), [
    { role: "user", content: "count" },
    { role: "assistant", content: "one" },
    { role: "user", content: "stop" },
  ]);
});

test("a new prompt during a reply cancels the old reply first", async () => {
  const llm = new ScriptedLlm(["a ", "b ", "c ", "d"], 20);
  const { session } = setup(llm);
  const first = session.handle({ type: "prompt", voicePrompt: "one", last: true });
  await new Promise((r) => setTimeout(r, 30));
  const second = session.handle({ type: "prompt", voicePrompt: "two", last: true });
  await Promise.all([first, second]);
  const lastCall = llm.calls[1]!;
  assert.equal(lastCall.at(-1)?.content, "two");
  assert.equal(lastCall.filter((m) => m.role === "user").length, 2);
});

test("an empty LLM reply still ends the talk cycle with a spoken fallback", async () => {
  const { session, sent } = setup(new ScriptedLlm([]));
  await session.handle({ type: "prompt", voicePrompt: "hello", last: true });
  assert.equal(sent.length, 1);
  assert.deepEqual({ ...sent[0], token: undefined }, { type: "text", token: undefined, last: true });
});

test("an LLM failure is spoken as a short apology instead of dropping the call", async () => {
  const failing: Llm = {
    async *stream() {
      throw new Error("upstream 500");
    },
  };
  const { session, sent } = setup(failing);
  await session.handle({ type: "prompt", voicePrompt: "hello", last: true });
  assert.equal(sent.at(-1)?.type, "text");
  assert.equal((sent.at(-1) as { last: boolean }).last, true);
  assert.match(sent.map((m) => ("token" in m ? m.token : "")).join(""), /sorry/i);
});

test("a model that goes quiet is given up on, so the caller is not left in silence", async () => {
  const stalled: Llm = {
    async *stream(_messages, signal) {
      yield "Let me ";
      yield "see";
      // Like the real client, this ends quietly when it is aborted.
      await new Promise((resolve) => signal.addEventListener("abort", resolve));
    },
  };
  const sent: OutgoingMessage[] = [];
  const session = new RelaySession({ llm: stalled, systemPrompt: "SYS", send: (m) => sent.push(m), stallMs: 30 });
  await session.handle({ type: "prompt", voicePrompt: "hello", last: true });
  assert.match(sent.map((m) => m.token).join(""), /^Let me see Sorry/);
  assert.equal(sent.at(-1)?.last, true);
});

test("nothing starts after the call has ended", async () => {
  const llm = new ScriptedLlm(["a ", "b ", "c"], 20);
  const { session } = setup(llm);
  const first = session.handle({ type: "prompt", voicePrompt: "one", last: true });
  await new Promise((r) => setTimeout(r, 30));
  const second = session.handle({ type: "prompt", voicePrompt: "two", last: true });
  await session.close();
  await Promise.all([first, second]);
  assert.equal(llm.calls.length, 1);
});

test("a slow model is not cut off while words keep coming", async () => {
  const sent: OutgoingMessage[] = [];
  const llm = new ScriptedLlm(["a ", "b ", "c ", "d ", "e"], 20);
  const session = new RelaySession({ llm, systemPrompt: "SYS", send: (m) => sent.push(m), stallMs: 60 });
  await session.handle({ type: "prompt", voicePrompt: "count", last: true });
  assert.equal(sent.map((m) => m.token).join(""), "a b c d e");
});

test("on an outbound call the model knows the failure and what it already said", async () => {
  const llm = new ScriptedLlm(["ok"]);
  const incident = { failure: { failed_step: "Run tests" }, briefing: "The tests failed on main." };
  const session = new RelaySession({ llm, systemPrompt: "SYS", send: () => {}, incident: (id) => (id === "42-1" ? incident : undefined) });
  await session.handle({ type: "setup", callSid: "CA1", customParameters: { incident: "42-1" } });
  await session.handle({ type: "prompt", voicePrompt: "who broke it", last: true });

  const [system, pickup, briefing, question] = llm.calls[0]!;
  assert.match(system!.content, /^SYS\n[\s\S]*"failed_step":"Run tests"/);
  assert.equal(pickup?.role, "user");
  assert.deepEqual(briefing, { role: "assistant", content: "The tests failed on main." });
  assert.deepEqual(question, { role: "user", content: "who broke it" });
});
