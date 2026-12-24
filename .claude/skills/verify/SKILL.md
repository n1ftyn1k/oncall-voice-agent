---
name: verify
description: Check a change to the voice agent by holding a text call with the real server. Use before committing any change to src/. Not for docs alone.
---

1. `npm ci`, `npm test` and `npm run typecheck`. All offline.
2. Hold a call with no model and no keys:

   ```bash
   (echo "what broke?"; sleep 2) | LLM_PROVIDER=fake node src/harness.ts
   ```

   Expect the greeting, then "Fake reply. You said: what broke?", then a clean exit.
3. Changes to the "confirm" gate, demo limits or signature checks need a test for the refusal too:
   "yes" must not count as "confirm", and an unsigned request must be rejected.
4. Try to break it: talk over a reply, hang up mid-action, send the same webhook twice.

**Ask first:** `npm run test:live`, and `npm run harness` with a real `.env`. They use the paid model and
open real issues and pull requests in the sandbox repo.

**After a deploy,** `docker ps` must show `oncall-voice-agent` as healthy.

Say what you ran and what it showed.
