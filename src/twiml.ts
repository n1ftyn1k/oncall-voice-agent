import twilio from "twilio";

export function conversationRelayTwiml(relayUrl: string, greeting: string): string {
  const response = new twilio.twiml.VoiceResponse();
  response.connect().conversationRelay({ url: relayUrl, welcomeGreeting: greeting });
  return response.toString();
}
