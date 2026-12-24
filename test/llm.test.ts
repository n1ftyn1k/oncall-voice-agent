import { test } from "vitest";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { ChatCompletionsLlm, type LlmChunk } from "../src/llm.ts";

// A stand-in for an OpenAI-compatible chat completions endpoint (SSE), replaying the given deltas.
async function fakeEndpoint(deltas: Record<string, unknown>[]) {
  const requests: { auth?: string; body: any }[] = [];
  const server = createServer(async (req: IncomingMessage, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    requests.push({ auth: req.headers.authorization, body: JSON.parse(raw) });
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (delta: unknown, finish: string | null) =>
      res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    for (const d of deltas) send(d, null);
    send({}, "stop");
    res.end("data: [DONE]\n\n");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return { baseURL: `http://127.0.0.1:${port}/v1/`, requests, close: () => server.close() };
}

async function collect(stream: AsyncIterable<LlmChunk>) {
  const out: LlmChunk[] = [];
  for await (const c of stream) out.push(c);
  return out;
}

test("streams content deltas from an OpenAI-compatible endpoint", async () => {
  const fake = await fakeEndpoint([{ content: "Hello" }, { content: " there" }]);
  try {
    const llm = new ChatCompletionsLlm({ apiKey: "k", model: "some/model", baseURL: fake.baseURL });
    const out = await collect(llm.stream([{ role: "user", content: "hi" }], new AbortController().signal));

    assert.deepEqual(out, ["Hello", " there"]);
    assert.equal(fake.requests[0]?.auth, "Bearer k");
    assert.equal(fake.requests[0]?.body.model, "some/model");
    assert.equal(fake.requests[0]?.body.stream, true);
    assert.equal(fake.requests[0]?.body.tools, undefined);
  } finally {
    fake.close();
  }
});

test("assembles fragmented tool calls and sends tool history in OpenAI format", async () => {
  const fake = await fakeEndpoint([
    { content: "Checking." },
    { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "get_ci_failure", arguments: "" } }] },
    { tool_calls: [{ index: 0, function: { arguments: '{"a":' } }] },
    { tool_calls: [{ index: 0, function: { arguments: "1}" } }] },
  ]);
  try {
    const llm = new ChatCompletionsLlm({ apiKey: "k", model: "m", baseURL: fake.baseURL });
    const tools = [{ name: "get_ci_failure", description: "d", parameters: { type: "object", properties: {} } }];
    const out = await collect(
      llm.stream(
        [
          { role: "user", content: "what broke" },
          { role: "assistant", content: "", toolCalls: [{ id: "call_0", name: "x", arguments: "{}" }] },
          { role: "tool", toolCallId: "call_0", content: "result" },
        ],
        new AbortController().signal,
        tools,
      ),
    );

    // The empty strings show the model is still working while the arguments come in.
    assert.deepEqual(out, ["Checking.", "", "", "", { id: "call_1", name: "get_ci_failure", arguments: '{"a":1}' }]);
    const body = fake.requests[0]?.body;
    assert.deepEqual(body.tools, [{ type: "function", function: tools[0] }]);
    assert.deepEqual(body.messages.slice(1), [
      { role: "assistant", content: "", tool_calls: [{ id: "call_0", type: "function", function: { name: "x", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "call_0", content: "result" },
    ]);
  } finally {
    fake.close();
  }
});
