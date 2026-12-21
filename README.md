# oncall-voice-agent

When a CI pipeline fails, this agent phones the on-call engineer. It explains what broke, answers follow-up questions, and carries out spoken commands such as "rerun the job", "revert that commit" or "open an issue". Every write action needs a spoken confirmation first and is recorded in an audit log.

Built for the [Twilio Voice AI Hackathon](https://twilio.devpost.com/) (Track 1) with Twilio Conversation Relay. The LLM runs on Nebius Token Factory.

**Status:** work in progress.

## License

MIT
