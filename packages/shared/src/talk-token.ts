import { createHmac, timingSafeEqual } from "node:crypto";

// The /talk browser session's tenant (M6, ADR 0011). The web app signs a
// short-lived token for the signed-in user's tenant with TALK_TOKEN_SECRET;
// the gateway verifies it on session.start and runs the call as that tenant.
// Server-side only (node:crypto): import from "@parley/shared/talk-token",
// never from the browser bundle.

export const TALK_TOKEN_TTL_MS = 60_000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function mac(tenantId: string, expiry: number, secret: string): string {
  return createHmac("sha256", secret).update(`talk:${tenantId}:${expiry}`).digest("base64url");
}

export function createTalkToken(tenantId: string, secret: string, now = Date.now()): string {
  if (!UUID.test(tenantId)) throw new Error("createTalkToken needs a tenant UUID");
  const expiry = now + TALK_TOKEN_TTL_MS;
  return `${tenantId}.${expiry}.${mac(tenantId, expiry, secret)}`;
}

/** The tenant a valid, unexpired token names, or null. */
export function verifyTalkToken(token: string, secret: string, now = Date.now()): string | null {
  const match = /^([0-9a-f-]{36})\.(\d+)\.([\w-]{43})$/i.exec(token);
  if (!match?.[1] || !match[2] || !match[3] || !UUID.test(match[1])) return null;
  const expiry = Number(match[2]);
  if (!Number.isSafeInteger(expiry) || now >= expiry || expiry - now > TALK_TOKEN_TTL_MS) {
    return null;
  }
  const expected = Buffer.from(mac(match[1], expiry, secret));
  const actual = Buffer.from(match[3]);
  return actual.length === expected.length && timingSafeEqual(actual, expected) ? match[1] : null;
}
