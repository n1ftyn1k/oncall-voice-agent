import OpenAI from "openai";

export type ChatMessage = { role: "system" | "user" | "assistant"; content: string };

export interface Llm {
  stream(messages: ChatMessage[], signal: AbortSignal): AsyncIterable<string>;
}

export const TOKEN_FACTORY_BASE_URL = "https://api.tokenfactory.nebius.com/v1/";

/** Nebius Token Factory through its OpenAI-compatible chat completions API. */
export class NebiusLlm implements Llm {
  private client: OpenAI;
  private model: string;

  constructor(opts: { apiKey: string; model: string; baseURL?: string }) {
    this.client = new OpenAI({ apiKey: opts.apiKey, baseURL: opts.baseURL ?? TOKEN_FACTORY_BASE_URL });
    this.model = opts.model;
  }

  async *stream(messages: ChatMessage[], signal: AbortSignal): AsyncIterable<string> {
    const stream = await this.client.chat.completions.create(
      { model: this.model, messages, stream: true },
      { signal },
    );
    for await (const chunk of stream) {
      const token = chunk.choices[0]?.delta?.content;
      if (token) yield token;
    }
  }
}

/** Offline stand-in: replies without a network call, streamed word by word. */
export class FakeLlm implements Llm {
  async *stream(messages: ChatMessage[], signal: AbortSignal): AsyncIterable<string> {
    const heard = messages.findLast((m) => m.role === "user")?.content ?? "";
    const reply = `Fake reply. You said: ${heard}`;
    for (const word of reply.split(/(?<= )/)) {
      if (signal.aborted) return;
      await new Promise((r) => setTimeout(r, 30));
      yield word;
    }
  }
}
