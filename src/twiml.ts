import twilio from "twilio";

/** Words the speech recognition must not miss. */
const HINTS = "confirm,revert,rerun,pull request,commit,CI";

/**
 * `parameters` come back as customParameters in the relay's setup message.
 * `goodbye` is spoken if the server ends the session while the caller is still there.
 */
export function conversationRelayTwiml(
  relayUrl: string,
  greeting: string,
  parameters: Record<string, string> = {},
  goodbye?: string,
): string {
  const response = new twilio.twiml.VoiceResponse();
  const relay = response.connect().conversationRelay({
    url: relayUrl,
    welcomeGreeting: greeting,
    hints: HINTS,
    dtmfDetection: true,
    // A key press must not cut off the reply it starts.
    interruptible: "speech",
    // Pressing 1 works before the agent has finished asking. Typed as a boolean in the SDK, but
    // Twilio documents none, dtmf, speech or any.
    reportInputDuringAgentSpeech: "dtmf" as unknown as boolean,
  });
  for (const [name, value] of Object.entries(parameters)) relay.parameter({ name, value });
  if (goodbye) response.say(goodbye);
  return response.toString();
}

export function hangUpTwiml(message: string): string {
  const response = new twilio.twiml.VoiceResponse();
  response.say(message);
  response.hangup();
  return response.toString();
}
