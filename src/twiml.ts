import twilio from "twilio";

/** `parameters` come back as customParameters in the relay's setup message. */
export function conversationRelayTwiml(relayUrl: string, greeting: string, parameters: Record<string, string> = {}): string {
  const response = new twilio.twiml.VoiceResponse();
  const relay = response.connect().conversationRelay({ url: relayUrl, welcomeGreeting: greeting });
  for (const [name, value] of Object.entries(parameters)) relay.parameter({ name, value });
  return response.toString();
}
