import { test } from "vitest";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { NebiusLlm } from "../src/llm.ts";

// A stand-in for the Token Factory chat completions endpoint (OpenAI-compatible SSE).
async function fakeTokenFactory(tokens: string[]) {
  const requests: { auth?: string; body: any }[] = [];
  const server = createServer(async (req: IncomingMessage, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    requests.push({ auth: req.headers.authorization, body: JSON.parse(raw) });
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const t of tokens) {
      const chunk = { id: "c1", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta: { content: t }, finish_reason: null }] };
      res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    }
    res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return { baseURL: `http://127.0.0.1:${port}/v1/`, requests, close: () => server.close() };
}

test("streams content deltas from an OpenAI-compatible endpoint", async () => {
  const fake = await fakeTokenFactory(["Hello", " there"]);
  try {
    const llm = new NebiusLlm({ apiKey: "k", model: "some/model", baseURL: fake.baseURL });
    const out: string[] = [];
    for await (const t of llm.stream([{ role: "user", content: "hi" }], new AbortController().signal)) out.push(t);

    assert.deepEqual(out, ["Hello", " there"]);
    assert.equal(fake.requests[0]?.auth, "Bearer k");
    assert.equal(fake.requests[0]?.body.model, "some/model");
    assert.equal(fake.requests[0]?.body.stream, true);
  } finally {
    fake.close();
  }
});
