# oncall-voice-agent

**When a build breaks, this agent phones the engineer on call, explains what went wrong, and fixes it by voice.**

A failed build at 2 AM usually means getting up, finding a laptop and reading logs. This agent reads the log first, then calls. You can interrupt it, ask questions, and say "revert that commit", "rerun it" or "open an issue" without getting out of bed. Nothing changes until you say "confirm" or press 1.

Built for the [Twilio Voice AI Hackathon](https://twilio.devpost.com/) (Track 1) with Twilio Conversation Relay.

**Status:** deployed and tested end to end with the text stand-in for a phone call. Real phone calls come next; they need an upgraded Twilio account.

## What a call sounds like

From a test call against the [sandbox repo](https://github.com/n1ftyn1k/oncall-sandbox), shortened:

> **Agent:** Hi, this is the on-call assistant demo. You are the engineer on call. The CI run on the demo branch just failed in the test job, because add of 2 and 2 should be 4 but came back as 5.
>
> **Caller:** Revert it then.
>
> **Agent:** The revert is ready but not done yet. To open a pull request, say "confirm"; anything else cancels it.
>
> **Caller:** Yes.
>
> **Agent:** The pull request isn't open yet, because I need the exact word.
>
> **Caller:** Confirm.
>
> **Agent:** Okay, doing that now. The revert pull request is open, it's number 50.

## How it works

![Architecture: a failed GitHub build triggers a briefing and a phone call through Twilio. The caller talks to the call session, and changes reach GitHub only through the confirmation gate.](docs/architecture.svg)

1. **A build fails.** GitHub sends a webhook. The server reads the failure log and has the LLM write a short briefing.
2. **The phone rings.** The briefing is ready before the call is placed, so it starts the moment you pick up. If GitHub or the LLM is down, you still get a plain "CI just failed" call.
3. **You talk.** Twilio turns speech into text and back, and the server only handles text. Replies stream word by word. If you talk over the agent it stops, and it remembers only what you actually heard.
4. **You decide.** The LLM can look things up freely, but it can only ask for a change. The server holds the change and runs it if you say "confirm" next, or press 1. Anything else you say, even "yes", drops it.

Only failures on the default branch cause a call, and each failed attempt calls once.

### Why it is safe to give it write access

- **The "confirm" check is code, not a prompt.** The LLM cannot talk its way past it. Only a short list of phrases counts, and "confirm the rerun" does not confirm a waiting revert. One confirmation covers one change, and only after the agent has finished asking.
- **Reverts and issues are easy to undo.** A revert opens a pull request and never pushes to the branch.
- **Every request is signed.** Twilio and GitHub signatures are checked on each webhook and on the WebSocket handshake; anything else is rejected.
- **Every change is logged.** `audit.jsonl` records each one as asked for, done, failed or dropped.

## Demo mode

With `DEMO_BRANCH` set, anyone can call and play the on-call engineer. Only `ON_CALL_NUMBER` gets the engineer's line.

- The call opens with a briefing on a build that is broken on purpose. The caller can ask what broke, then ask for a revert, a rerun or an issue, and say "confirm".
- Demo calls act only on the demo branch. Their tools take no arguments, so nothing a stranger says can reach `main` or end up as text in a public issue.
- Every caller starts from the same broken build, because a revert only opens a pull request. Demo pull requests and issues close by themselves after about an hour.
- The server starts a fresh failing build before the old one becomes too old, or too often rerun, for GitHub to rerun.
- Limits: 5 minutes a call, 5 calls a day per number, 25 a day in total and 3 at once. They are set in `src/config.ts`, and the counts start over when the server restarts.

## Set it up

You need Node.js 22.18 or later. It runs the TypeScript directly, so there is no build step. Each step below adds one thing, and you can stop after any of them.

### 1. Try it offline, without any keys

```bash
git clone https://github.com/n1ftyn1k/oncall-voice-agent.git
cd oncall-voice-agent
npm install
cp .env.example .env
npm test
npm run harness
```

The harness plays the phone: type what the caller says, and read what the agent would speak. Typing while it is still replying is like talking over it. Press Ctrl-D to hang up. Without a model the agent only repeats what you typed, which is enough to check that everything runs.

### 2. Add a model

In `.env`, set `LLM_PROVIDER` and that provider's key and model:

| Provider | Settings | Tested |
|---|---|---|
| `anthropic` | `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL` | Yes. The deployed agent runs `claude-opus-5-6`. |
| `nebius` | `NEBIUS_API_KEY`, `NEBIUS_MODEL` | Only against a stand-in so far, not with a real key. |

### 3. Give it a repo with a broken build

Copy the sandbox into a new, empty public repo of yours (here `YOU/oncall-sandbox`). Its last commit breaks the tests on purpose, so pushing it starts a build that fails.

```bash
git clone https://github.com/n1ftyn1k/oncall-sandbox.git
cd oncall-sandbox
git remote set-url origin https://github.com/YOU/oncall-sandbox.git
git push origin main origin/demo:refs/heads/demo
```

Then create a [fine-grained token](https://github.com/settings/personal-access-tokens) for that repo only, with read and write access to Actions, Contents, Issues and Pull requests. Set it in `.env`:

```bash
GITHUB_TOKEN=your-token
SANDBOX_REPO=YOU/oncall-sandbox
DEMO_BRANCH=demo
```

Now `npm run harness` plays a real call: ask "what broke?", then "revert it", then "confirm", and look for the pull request in your repo. `npm run harness -- --demo` calls as a demo visitor instead; the first time takes a minute, because it has to break a build.

### 4. Take real calls

1. Upgrade your Twilio account. Trial accounts block Conversation Relay.
2. In the Twilio Console, accept the Predictive and Generative AI/ML Features Addendum (Voice > Settings > Privacy & Security), and buy a number that can make voice calls.
3. Run the server at a public https address, and set `PUBLIC_BASE_URL` to exactly that address, because signatures are checked against it. Set `TWILIO_AUTH_TOKEN` too.
4. Point the number's voice webhook at `PUBLIC_BASE_URL/voice`, using POST.

### 5. Have it call you when a build fails

1. Set `GITHUB_WEBHOOK_SECRET` to a long random string.
2. In your sandbox repo, add a webhook to `PUBLIC_BASE_URL/github` with that secret, content type `application/json`, and only the "Workflow runs" event.
3. Set `ON_CALL_NUMBER`, `TWILIO_FROM_NUMBER` and `TWILIO_ACCOUNT_SID`. Until all three are set, the server writes the briefing to its log and calls nobody.

## Deploy

`docker compose up -d --build` runs it in a container that reads `.env` (never copied into the image), listens on `127.0.0.1:5011` for a reverse proxy, and keeps the audit log on a volume. The container runs as a non-root user with a read-only filesystem, 384 MB of memory and half a CPU.

Before you run it, change two things in `docker-compose.yml`: set `PUBLIC_BASE_URL` to your own https address, and replace the external `app-network` with your proxy's Docker network, or remove both `networks` sections.

## Tests

- `npm test` runs the unit tests, offline.
- `npm run typecheck` checks the types.
- `npm run test:live` uses the model and sandbox repo from your `.env`. The latest commit on `main` must be the one that breaks CI. It plays whole calls, and closes the issues and pull requests it opens. Wait a minute before running it again, because it ends by rerunning the failed build.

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
| `docs/` | The architecture diagram (`architecture.svg`, and a PNG made from it) |

## License

MIT
