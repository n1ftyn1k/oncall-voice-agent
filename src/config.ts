import { FakeLlm, NebiusLlm, type Llm } from "./llm.ts";
import type { AppConfig } from "./server.ts";

export const SYSTEM_PROMPT = `You are an on-call assistant speaking to a software engineer over the phone.
Everything you write is read aloud by text-to-speech, so:
- Answer in one to three short sentences.
- Use plain spoken language. No markdown, lists, code blocks, URLs or emoji.
- Spell out symbols a voice would stumble on.
You cannot run, rerun, revert or change anything yet. If asked to, say that actions are not connected yet.`;

export const GREETING = "Hi, this is your on-call assistant. What do you need?";

export type RuntimeConfig = AppConfig & { port: number; host: string };

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`Missing ${name}. Copy .env.example to .env and fill it in.`);
  return value;
}

function llmFrom(env: NodeJS.ProcessEnv): Llm {
  const provider = env.LLM_PROVIDER ?? "fake";
  if (provider === "fake") return new FakeLlm();
  if (provider === "nebius") {
    return new NebiusLlm({ apiKey: required(env, "NEBIUS_API_KEY"), model: required(env, "NEBIUS_MODEL") });
  }
  throw new Error(`Unknown LLM_PROVIDER "${provider}". Use "nebius" or "fake".`);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): RuntimeConfig {
  const port = Number(env.PORT ?? 8080);
  return {
    port,
    host: env.HOST ?? "127.0.0.1",
    authToken: required(env, "TWILIO_AUTH_TOKEN"),
    publicBaseUrl: (env.PUBLIC_BASE_URL ?? `http://localhost:${port}`).replace(/\/+$/, ""),
    llm: llmFrom(env),
    systemPrompt: SYSTEM_PROMPT,
    greeting: GREETING,
  };
}
