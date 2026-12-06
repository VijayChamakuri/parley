import { resolveSession, type SessionUser } from "@parley/db/auth";
import { db } from "./db";

// Session handling shared by route handlers and pages. No Next.js imports
// here, so route handlers stay testable with a plain Request (ADR 0010).

export type { SessionUser };

export const SESSION_COOKIE = "parley_session";

/** httpOnly, SameSite=Lax, Secure outside development, 12 h (the session's expiry). */
export function sessionCookieOptions(expires: Date) {
  return {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax" as const,
    path: "/",
    expires,
  };
}

/** Set-Cookie value that clears the session cookie. */
export function clearSessionCookie(): string {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  return `${SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secure}`;
}

export function readCookie(header: string | null, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0 && part.slice(0, eq).trim() === name) {
      return decodeURIComponent(part.slice(eq + 1).trim());
    }
  }
  return undefined;
}

/** The signed-in user for a route handler's request, or null. */
export function sessionFromRequest(req: Request): Promise<SessionUser | null> {
  return resolveSession(db(), readCookie(req.headers.get("cookie"), SESSION_COOKIE));
}

const NO_STORE = { "Cache-Control": "private, no-store" };

export const respond = {
  json: (body: unknown, status = 200) => Response.json(body, { status, headers: NO_STORE }),
  unauthorized: () => Response.json({ error: "unauthorized" }, { status: 401, headers: NO_STORE }),
  forbidden: () => Response.json({ error: "forbidden" }, { status: 403, headers: NO_STORE }),
  // Another tenant's row and a missing row look the same: 404, never 403.
  notFound: () => Response.json({ error: "not_found" }, { status: 404, headers: NO_STORE }),
};
