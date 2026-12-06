import { type NextRequest, NextResponse } from "next/server";

// Proxy (Next.js 16's middleware): a fast first gate on every page and API
// route except login, the Stripe webhook and the public /status page (M6). It only checks that a session
// cookie is present and well formed; each page and route handler then checks
// the session against the database (lib/session.ts, lib/auth.ts), because the
// proxy alone is not enough (ADR 0010).

const SESSION_COOKIE = "parley_session";
const COOKIE_SHAPE = /^[0-9a-f-]{36}\.[\w-]{43}$/i;

export function proxy(request: NextRequest) {
  const value = request.cookies.get(SESSION_COOKIE)?.value;
  if (value && COOKIE_SHAPE.test(value)) return NextResponse.next();
  const { pathname, search } = request.nextUrl;
  if (pathname.startsWith("/api/")) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const login = new URL("/login", request.url);
  if (pathname !== "/") login.searchParams.set("next", pathname + search);
  return NextResponse.redirect(login);
}

export const config = {
  matcher: [
    "/((?!login|status|api/stripe/webhook|_next/static|_next/image|favicon.ico|icon.svg|worklets/).*)",
  ],
};
