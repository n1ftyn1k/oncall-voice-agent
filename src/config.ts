import { Octokit } from "@octokit/rest";
import twilio from "twilio";
import { describeFailure, githubTools, jsonlAudit } from "./agent.ts";
import { GitHubTools } from "./github.ts";
import { Incidents } from "./incident.ts";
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

const BRIEFING = `${VOICE_RULES}
You are phoning the engineer because a CI run just failed. The user message is the failure, as JSON.
Write what you say when they pick up, and nothing else:
- Start with "Hi, this is your on-call assistant."
- Say what failed on which branch, the cause as the log shows it, and which commit by whom.
- End by asking whether they want a rerun, a revert or an issue.
Use at most four short sentences.`;

/** Caps what one call can cost, such as one answered by voicemail that never hangs up. */
const MAX_CALL_SECONDS = 600;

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

/** GitHub access is on only when a token and a repo are both set. */
function gitHubFrom(env: NodeJS.ProcessEnv) {
  const token = env.GITHUB_TOKEN?.trim();
  const repo = env.SANDBOX_REPO?.trim();
  if (!token || !repo) return undefined;
  const [owner, name] = repo.split("/");
  if (!owner || !name) throw new Error(`SANDBOX_REPO must look like owner/name, got "${repo}".`);
  return { repo, gh: new GitHubTools({ octokit: new Octokit({ auth: token }), owner, repo: name }) };
}

/** Phones the engineer. Until the phone settings are filled in, it only logs that it would. */
function callerFrom(env: NodeJS.ProcessEnv, publicBaseUrl: string): (incidentId: string) => Promise<void> {
  if (!["ON_CALL_NUMBER", "TWILIO_ACCOUNT_SID", "TWILIO_FROM_NUMBER"].some((name) => env[name]?.trim())) {
    return async (id) => console.log(`[incident ${id}] outbound calls are not set up, so nobody was phoned`);
  }
  const client = twilio(required(env, "TWILIO_ACCOUNT_SID"), required(env, "TWILIO_AUTH_TOKEN"));
  const from = required(env, "TWILIO_FROM_NUMBER");
  const to = required(env, "ON_CALL_NUMBER");
  return async (id) => {
    const url = `${publicBaseUrl}/voice?incident=${id}`;
    const call = await client.calls.create({ to, from, url, timeLimit: MAX_CALL_SECONDS });
    console.log(`[incident ${id}] phoning the engineer, call ${call.sid}`);
  };
}

function webhookFrom(env: NodeJS.ProcessEnv, github: ReturnType<typeof gitHubFrom>, llm: Llm, publicBaseUrl: string) {
  const webhookSecret = env.GITHUB_WEBHOOK_SECRET?.trim();
  if (!webhookSecret) return undefined;
  if (!github) throw new Error("GITHUB_WEBHOOK_SECRET needs GITHUB_TOKEN and SANDBOX_REPO too.");
  const { gh, repo } = github;
  const incidents = new Incidents({
    llm,
    lookUp: async (runId) => describeFailure(gh, await gh.failedRun(runId)),
    briefingPrompt: BRIEFING,
    placeCall: callerFrom(env, publicBaseUrl),
  });
  return { webhookSecret, repo, incidents };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): RuntimeConfig {
  const port = Number(env.PORT ?? 8080);
  const publicBaseUrl = (env.PUBLIC_BASE_URL ?? `http://localhost:${port}`).replace(/\/+$/, "");
  const llm = llmFrom(env);
  const github = gitHubFrom(env);
  const tools = github ? githubTools(github.gh) : [];
  return {
    port,
    host: env.HOST ?? "127.0.0.1",
    authToken: required(env, "TWILIO_AUTH_TOKEN"),
    publicBaseUrl,
    llm,
    systemPrompt: tools.length > 0 ? WITH_TOOLS : WITHOUT_TOOLS,
    tools,
    audit: jsonlAudit(env.AUDIT_LOG ?? "audit.jsonl"),
    greeting: GREETING,
    github: webhookFrom(env, github, llm, publicBaseUrl),
  };
}
