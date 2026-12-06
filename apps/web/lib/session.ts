import { resolveSession, type SessionUser } from "@parley/db/auth";
import { cookies } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { SESSION_COOKIE } from "./auth";
import { db } from "./db";

// Server components: every dashboard page calls one of these first. The proxy
// only checks that a cookie is present; this is the check that counts.

export async function pageSession(): Promise<SessionUser | null> {
  const value = (await cookies()).get(SESSION_COOKIE)?.value;
  return resolveSession(db(), value);
}

export async function requirePageSession(): Promise<SessionUser> {
  const session = await pageSession();
  if (!session) redirect("/login");
  return session;
}

/** Owner-only pages are a 404 for staff, like a page that does not exist. */
export async function requireOwnerPage(): Promise<SessionUser> {
  const session = await requirePageSession();
  if (session.role !== "owner") notFound();
  return session;
}
