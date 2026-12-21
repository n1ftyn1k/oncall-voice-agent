# oncall-voice-agent

When a CI pipeline fails, this agent phones the on-call engineer. It explains what broke, answers follow-up questions, and carries out spoken commands such as "rerun the job", "revert that commit" or "open an issue". Every write action needs a spoken confirmation first and is recorded in an audit log.

Built for the [Twilio Voice AI Hackathon](https://twilio.devpost.com/) (Track 1) with Twilio Conversation Relay. The LLM runs on Nebius Token Factory.

**Status:** work in progress. The call loop works end to end against a local harness; GitHub actions, outbound calls and the audit log come next.

## How it works

```
Phone ⇄ Twilio Voice ──POST /voice──▶ this server ──TwiML <Connect><ConversationRelay url="wss://…/relay">
                     ◀════ WebSocket /relay ════▶ RelaySession ──▶ LLM (Nebius Token Factory, streaming)
```

- Twilio does speech-to-text and text-to-speech; the server only sees text.
- `POST /voice` and the `/relay` WebSocket handshake both require a valid `X-Twilio-Signature`; anything else is rejected.
- Replies stream token by token; the final token carries `last: true`.
- If the caller talks over the agent, Twilio sends an `interrupt`; the reply stops and the history keeps only what the caller actually heard.

## Run it locally

Needs Node.js 22.18 or later (runs TypeScript directly, no build step).

```bash
npm install
cp .env.example .env
npm test
npm run harness
```

`npm run harness` starts the server in-process and plays the caller: type a line, and the agent's reply streams back. Typing while it is still replying acts like barging in. With `LLM_PROVIDER=fake` it runs fully offline; set `LLM_PROVIDER=nebius`, `NEBIUS_API_KEY` and `NEBIUS_MODEL` in `.env` to use Token Factory.

`npm run test:live` checks the GitHub tools against a real sandbox repo whose latest commit on `main` breaks CI (for example [oncall-sandbox](https://github.com/n1ftyn1k/oncall-sandbox)). Set `GITHUB_TOKEN` and `SANDBOX_REPO=owner/name`; it closes or deletes everything it creates.

`npm start` runs the server for real calls. Set `PUBLIC_BASE_URL` to the public https address Twilio calls, because signatures are checked against it, and point the Twilio number's voice webhook at `PUBLIC_BASE_URL/voice`.

## Layout

| File | What it does |
|---|---|
| `src/server.ts` | HTTP endpoints and the `/relay` WebSocket, with signature checks |
| `src/relay.ts` | One call: turns, streaming, interrupts, history |
| `src/llm.ts` | Token Factory client (OpenAI-compatible API) and an offline fake |
| `src/github.ts` | Latest failed run, failure log excerpt, rerun failed jobs, revert via PR, create issue |
| `src/signature.ts`, `src/twiml.ts` | Twilio signature check and Conversation Relay TwiML |
| `src/config.ts`, `src/main.ts` | Environment config and the entry point |
| `src/harness.ts` | Local text stand-in for a phone call |

## License

MIT
