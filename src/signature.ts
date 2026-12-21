import twilio from "twilio";

/**
 * Checks the X-Twilio-Signature header. Twilio signs the exact public URL it
 * called, plus the form parameters (none for the WebSocket handshake).
 */
export function isValidTwilioRequest(
  authToken: string,
  signature: string | undefined,
  url: string,
  params: Record<string, string>,
): boolean {
  if (!signature) return false;
  return twilio.validateRequest(authToken, signature, url, params);
}
