import twilio from "twilio";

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
  const relay = response.connect().conversationRelay({ url: relayUrl, welcomeGreeting: greeting });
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
