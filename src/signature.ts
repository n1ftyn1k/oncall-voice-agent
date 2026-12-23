import { createHmac, timingSafeEqual } from "node:crypto";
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

/** Checks the X-Hub-Signature-256 header, an HMAC of the exact bytes GitHub sent. */
export function isValidGitHubRequest(secret: string, signature: string | undefined, body: Buffer): boolean {
  if (!signature) return false;
  const expected = Buffer.from(`sha256=${createHmac("sha256", secret).update(body).digest("hex")}`);
  const actual = Buffer.from(signature);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
