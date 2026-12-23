# oncall-voice-agent

When a CI pipeline fails, this agent phones the on-call engineer. It explains what broke, answers follow-up questions, and carries out spoken commands such as "rerun the job", "revert that commit" or "open an issue". Every write action needs a spoken confirmation first and is recorded in an audit log.

Built for the [Twilio Voice AI Hackathon](https://twilio.devpost.com/) (Track 1) with Twilio Conversation Relay. The LLM runs on Nebius Token Factory; Claude works too, through Anthropic's OpenAI-compatible endpoint.

**Status:** work in progress. The call loop, GitHub tools, spoken confirmation, audit log, the failed-build webhook and demo mode work and are deployed. Real phone calls come next: they need an upgraded Twilio account.

## How it works

```
Phone ⇄ Twilio Voice ──POST /voice──▶ this server ──TwiML <Connect><ConversationRelay url="wss://…/relay">
                     ◀════ WebSocket /relay ════▶ RelaySession ──▶ LLM (Nebius Token Factory, streaming)

GitHub Actions fails ──POST /github──▶ this server ──▶ reads the log, writes a briefing ──▶ Twilio places the call ──▶ POST /voice
```

- When CI fails on the default branch, GitHub calls `POST /github`. The server reads the failure log, has the LLM write a short briefing, and only then phones the engineer, so the briefing starts the moment they pick up. If GitHub or the LLM is down, it phones with a plain "CI just failed" instead.
- Each failed attempt phones once. Failures on other branches and in forks phone nobody.
- `POST /github` requires a valid `X-Hub-Signature-256`.
- Twilio does speech-to-text and text-to-speech; the server only sees text.
- `POST /voice` and the `/relay` WebSocket handshake both require a valid `X-Twilio-Signature`; anything else is rejected.
- Replies stream token by token; the final token carries `last: true`.
- If the caller talks over the agent, Twilio sends an `interrupt`; the reply stops and the history keeps only what the caller actually heard.
- The model gets four tools: `get_ci_failure` (read), and `rerun_failed_jobs`, `revert_commit` and `create_issue` (changes).
- A change never runs on the model's word. The server parks it and runs it only if the caller's next sentence is "confirm"; anything else drops it. This check is in code, not in the prompt.
- Every requested, confirmed, failed or dropped change is written to `audit.jsonl`, one JSON line each.

## Run it locally

Needs Node.js 22.18 or later (runs TypeScript directly, no build step).

```bash
npm install
cp .env.example .env
npm test
npm run harness
```

`npm run harness` starts the server in-process and plays the caller: type a line, and the agent's reply streams back. Typing while it is still replying acts like barging in. With `LLM_PROVIDER=fake` it runs fully offline (the fake model never calls tools). For a real model, set `LLM_PROVIDER=nebius` with `NEBIUS_API_KEY` and `NEBIUS_MODEL`, or `LLM_PROVIDER=anthropic` with `ANTHROPIC_API_KEY` and `ANTHROPIC_MODEL`. Set `GITHUB_TOKEN` and `SANDBOX_REPO` to turn the GitHub tools on.

`npm run test:live` checks the GitHub tools against a real sandbox repo whose latest commit on `main` breaks CI (for example [oncall-sandbox](https://github.com/n1ftyn1k/oncall-sandbox)). Set `GITHUB_TOKEN` and `SANDBOX_REPO=owner/name`; it closes or deletes everything it creates. With a real `LLM_PROVIDER` set too, it also plays a whole call (what broke, revert it, confirm) and prints the transcript with response times.

`npm start` runs the server for real calls. Set `PUBLIC_BASE_URL` to the public https address Twilio calls, because signatures are checked against it, and point the Twilio number's voice webhook at `PUBLIC_BASE_URL/voice`.

## Phone calls when CI fails

Set `GITHUB_WEBHOOK_SECRET` and add a webhook to the repo as described in `.env.example`. Then set `ON_CALL_NUMBER`, `TWILIO_FROM_NUMBER` and `TWILIO_ACCOUNT_SID`. Without those three, the server writes the briefing to its log and phones nobody.

## Demo mode

With `DEMO_BRANCH` set, anyone can call and play the on-call engineer. Only `ON_CALL_NUMBER` gets the engineer's line.

- The call opens with a briefing on a build that is broken on purpose. The caller can ask what broke, then ask for a revert, a rerun or an issue, and say "confirm".
- Demo calls act only on the demo branch. Their tools take no arguments, so nothing a stranger says can reach `main` or end up as text in a public issue.
- Every caller starts from the same broken build, because a revert only opens a pull request. Demo pull requests and issues close by themselves after about an hour.
- The server starts a fresh failing build before the old one becomes too old, or too often rerun, for GitHub to rerun.
- Limits: 5 minutes a call, 5 calls a day per number, 25 a day in total and 3 at once. They are set in `src/config.ts`, and the counts start over when the server restarts.

Try it without a phone: `npm run harness -- --demo`.

## Deploy

`docker compose up -d --build` runs it in a container that reads `.env` (never copied into the image), listens on `127.0.0.1:5011` for a reverse proxy, and keeps the audit log on a volume. The container runs as a non-root user with a read-only filesystem, 384 MB of memory and half a CPU. Set `PUBLIC_BASE_URL` in `docker-compose.yml` to your own https address.

## Layout

| File | What it does |
|---|---|
| `src/server.ts` | HTTP endpoints and the `/relay` WebSocket, with signature checks |
| `src/relay.ts` | One call: turns, streaming, interrupts, the tool loop and pending confirmations |
| `src/llm.ts` | OpenAI-compatible streaming client with tool calls (Token Factory or Claude) and an offline fake |
| `src/agent.ts` | The tools the model can call, the "confirm" check and the audit log |
| `src/incident.ts` | Which webhooks deserve a call, the briefing, and placing the call once |
| `src/demo.ts` | Demo mode: the build kept broken for visitors, their tools and the call limits |
| `src/github.ts` | Latest or given failed run, failure log excerpt, rerun failed jobs, revert via PR, create issue |
| `src/signature.ts`, `src/twiml.ts` | Twilio and GitHub signature checks, and Conversation Relay TwiML |
| `src/config.ts`, `src/main.ts` | Environment config and the entry point |
| `src/harness.ts` | Local text stand-in for a phone call |

## License

MIT
