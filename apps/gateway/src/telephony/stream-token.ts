import { createHmac } from "node:crypto";
import { safeEqual } from "./signature";

export const STREAM_TOKEN_TTL_MS = 60_000;

function mac(callSid: string, callerPhone: string | null, expiry: number, secret: string): string {
  return createHmac("sha256", secret)
    .update(JSON.stringify([callSid, callerPhone, expiry]))
    .digest("base64url");
}

export function createStreamToken(
  callSid: string,
  callerPhone: string | null,
  secret: string,
  now = Date.now(),
): string {
  const expiry = now + STREAM_TOKEN_TTL_MS;
  return `${expiry}.${mac(callSid, callerPhone, expiry, secret)}`;
}

export function verifyStreamToken(
  token: string,
  callSid: string,
  callerPhone: string | null,
  secret: string,
  now = Date.now(),
): boolean {
  const match = /^(\d+)\.([\w-]{43})$/.exec(token);
  if (!match) return false;
  const expiry = Number(match[1]);
  return (
    Number.isSafeInteger(expiry) &&
    now < expiry &&
    expiry - now <= STREAM_TOKEN_TTL_MS &&
    safeEqual(match[2] ?? "", mac(callSid, callerPhone, expiry, secret))
  );
}
