import { endSession } from "@parley/db/auth";
import { clearSessionCookie, readCookie, SESSION_COOKIE } from "../../lib/auth";
import { db } from "../../lib/db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** End the session (audited), clear the cookie and go to the login page. */
export async function POST(req: Request) {
  await endSession(db(), readCookie(req.headers.get("cookie"), SESSION_COOKIE));
  return new Response(null, {
    status: 303,
    headers: {
      Location: "/login",
      "Set-Cookie": clearSessionCookie(),
      "Cache-Control": "no-store",
    },
  });
}
