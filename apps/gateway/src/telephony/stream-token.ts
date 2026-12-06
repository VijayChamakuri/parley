import { createHmac } from "node:crypto";
import { safeEqual } from "./signature";

export const STREAM_TOKEN_TTL_MS = 60_000;

// A token signs the call, the caller and, for calls routed by the dialled
// number (M5), the tenant. Without a tenant the signed payload is unchanged,
// so the simulator's tokens keep working.
function mac(
  callSid: string,
  callerPhone: string | null,
  expiry: number,
  secret: string,
  tenantId?: string,
): string {
  const payload =
    tenantId === undefined
      ? [callSid, callerPhone, expiry]
      : [callSid, callerPhone, expiry, tenantId];
  return createHmac("sha256", secret).update(JSON.stringify(payload)).digest("base64url");
}

export function createStreamToken(
  callSid: string,
  callerPhone: string | null,
  secret: string,
  now = Date.now(),
  tenantId?: string,
): string {
  const expiry = now + STREAM_TOKEN_TTL_MS;
  return `${expiry}.${mac(callSid, callerPhone, expiry, secret, tenantId)}`;
}

export function verifyStreamToken(
  token: string,
  callSid: string,
  callerPhone: string | null,
  secret: string,
  now = Date.now(),
  tenantId?: string,
): boolean {
  const match = /^(\d+)\.([\w-]{43})$/.exec(token);
  if (!match) return false;
  const expiry = Number(match[1]);
  return (
    Number.isSafeInteger(expiry) &&
    now < expiry &&
    expiry - now <= STREAM_TOKEN_TTL_MS &&
    safeEqual(match[2] ?? "", mac(callSid, callerPhone, expiry, secret, tenantId))
  );
}
