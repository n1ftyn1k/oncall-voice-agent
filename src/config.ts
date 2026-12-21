import { Octokit } from "@octokit/rest";
import { githubTools, jsonlAudit } from "./agent.ts";
import { GitHubTools } from "./github.ts";
import { ANTHROPIC_OPENAI_BASE_URL, ChatCompletionsLlm, FakeLlm, TOKEN_FACTORY_BASE_URL, type Llm } from "./llm.ts";
import type { AppConfig } from "./server.ts";

const VOICE_RULES = `You are an on-call assistant speaking to a software engineer over the phone.
Everything you write is read aloud by text-to-speech, so:
- Answer in one to three short sentences.
- Use plain spoken language. No markdown, lists, code blocks, URLs or emoji.
- Spell out symbols a voice would stumble on, and say short commit ids as separate characters.`;

const WITH_TOOLS = `${VOICE_RULES}
You can look at the failing CI run and act on it with your tools.
- Before explaining a failure, call get_ci_failure. Explain the cause from the log, not from guesses.
- Before calling a tool, say a few words first, such as "Let me check."
- When the caller asks for a rerun, revert or issue, call that tool right away. Do not ask "are you sure" first.
  The tool does not act yet: it replies that it is waiting. Then ask the caller to say "confirm", naming the action.
  The server runs it only if their next sentence is "confirm".
- Never say an action happened unless a tool result says it did.`;

const WITHOUT_TOOLS = `${VOICE_RULES}
You cannot look at CI or change anything on this line. If asked to, say that GitHub is not connected.`;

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
    return new ChatCompletionsLlm({
      apiKey: required(env, "NEBIUS_API_KEY"),
      model: required(env, "NEBIUS_MODEL"),
      baseURL: TOKEN_FACTORY_BASE_URL,
    });
  }
  if (provider === "anthropic") {
    return new ChatCompletionsLlm({
      apiKey: required(env, "ANTHROPIC_API_KEY"),
      model: required(env, "ANTHROPIC_MODEL"),
      baseURL: ANTHROPIC_OPENAI_BASE_URL,
    });
  }
  throw new Error(`Unknown LLM_PROVIDER "${provider}". Use "nebius", "anthropic" or "fake".`);
}

/** GitHub actions are on only when a token and a repo are both set. */
function toolsFrom(env: NodeJS.ProcessEnv) {
  const token = env.GITHUB_TOKEN?.trim();
  const repo = env.SANDBOX_REPO?.trim();
  if (!token || !repo) return [];
  const [owner, name] = repo.split("/");
  if (!owner || !name) throw new Error(`SANDBOX_REPO must look like owner/name, got "${repo}".`);
  return githubTools(new GitHubTools({ octokit: new Octokit({ auth: token }), owner, repo: name }));
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): RuntimeConfig {
  const port = Number(env.PORT ?? 8080);
  const tools = toolsFrom(env);
  return {
    port,
    host: env.HOST ?? "127.0.0.1",
    authToken: required(env, "TWILIO_AUTH_TOKEN"),
    publicBaseUrl: (env.PUBLIC_BASE_URL ?? `http://localhost:${port}`).replace(/\/+$/, ""),
    llm: llmFrom(env),
    systemPrompt: tools.length > 0 ? WITH_TOOLS : WITHOUT_TOOLS,
    tools,
    audit: jsonlAudit(env.AUDIT_LOG ?? "audit.jsonl"),
    greeting: GREETING,
  };
}
