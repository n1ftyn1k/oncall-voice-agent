import OpenAI from "openai";

export type ToolCall = { id: string; name: string; arguments: string };

export type ChatMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string; toolCalls?: ToolCall[] }
  | { role: "tool"; toolCallId: string; content: string };

export type ToolSpec = { name: string; description: string; parameters: Record<string, unknown> };

/** A streamed piece of the reply: text to speak (empty while a tool call is being written), or a tool the model wants called. */
export type LlmChunk = string | ToolCall;

export interface Llm {
  stream(messages: ChatMessage[], signal: AbortSignal, tools?: ToolSpec[]): AsyncIterable<LlmChunk>;
}

export const TOKEN_FACTORY_BASE_URL = "https://api.tokenfactory.nebius.com/v1/";
// https://platform.claude.com/docs/en/cli-sdks-libraries/libraries/openai-sdk
export const ANTHROPIC_OPENAI_BASE_URL = "https://api.anthropic.com/v1/";

function toOpenAi(m: ChatMessage): OpenAI.Chat.ChatCompletionMessageParam {
  if (m.role === "tool") return { role: "tool", tool_call_id: m.toolCallId, content: m.content };
  if (m.role === "assistant" && m.toolCalls?.length) {
    return {
      role: "assistant",
      content: m.content,
      tool_calls: m.toolCalls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: c.arguments } })),
    };
  }
  return { role: m.role, content: m.content };
}

/**
 * Any OpenAI-compatible chat completions API: Nebius Token Factory, or Claude
 * through Anthropic's OpenAI SDK compatibility layer.
 */
export class ChatCompletionsLlm implements Llm {
  private client: OpenAI;
  private model: string;

  constructor(opts: { apiKey: string; model: string; baseURL: string }) {
    this.client = new OpenAI({ apiKey: opts.apiKey, baseURL: opts.baseURL });
    this.model = opts.model;
  }

  async *stream(messages: ChatMessage[], signal: AbortSignal, tools: ToolSpec[] = []): AsyncIterable<LlmChunk> {
    const stream = await this.client.chat.completions.create(
      {
        model: this.model,
        messages: messages.map(toOpenAi),
        stream: true,
        ...(tools.length > 0 && { tools: tools.map((t) => ({ type: "function" as const, function: t })) }),
      },
      { signal },
    );
    // Tool calls arrive in fragments keyed by index; hand them out once complete.
    const calls = new Map<number, ToolCall>();
    for await (const chunk of stream) {
      const delta = chunk.choices[0]?.delta;
      if (delta?.content) yield delta.content;
      else if (delta?.tool_calls) yield "";
      for (const part of delta?.tool_calls ?? []) {
        const call = calls.get(part.index) ?? { id: "", name: "", arguments: "" };
        call.id ||= part.id ?? "";
        call.name ||= part.function?.name ?? "";
        call.arguments += part.function?.arguments ?? "";
        calls.set(part.index, call);
      }
    }
    yield* calls.values();
  }
}

/** Offline stand-in: replies without a network call, streamed word by word. Never calls tools. */
export class FakeLlm implements Llm {
  async *stream(messages: ChatMessage[], signal: AbortSignal): AsyncIterable<LlmChunk> {
    const heard = messages.findLast((m) => m.role === "user")?.content ?? "";
    const reply = `Fake reply. You said: ${heard}`;
    for (const word of reply.split(/(?<= )/)) {
      if (signal.aborted) return;
      await new Promise((r) => setTimeout(r, 30));
      yield word;
    }
  }
}
