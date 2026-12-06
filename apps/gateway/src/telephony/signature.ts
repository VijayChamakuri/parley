import { createHmac, timingSafeEqual } from "node:crypto";

export function safeEqual(actual: string, expected: string): boolean {
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Twilio signs the public URL followed by the sorted names and values of all form fields. */
export function validTwilioSignature(
  url: string,
  fields: ReadonlyMap<string, string>,
  signature: string | undefined,
  authToken: string,
): boolean {
  if (!signature) return false;
  const hmac = createHmac("sha1", authToken).update(url);
  for (const name of [...fields.keys()].sort()) {
    hmac.update(name).update(fields.get(name) ?? "");
  }
  return safeEqual(signature, hmac.digest("base64"));
}
