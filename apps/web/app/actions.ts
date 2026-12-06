"use server";

import { randomUUID } from "node:crypto";
import { login } from "@parley/db/auth";
import { applySubscriptionUpdate, getBilling } from "@parley/db/billing";
import { deleteCall } from "@parley/db/retention";
import { cookies, headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { SESSION_COOKIE, sessionCookieOptions } from "../lib/auth";
import { createBillingProvider } from "../lib/billing";
import { db } from "../lib/db";
import { deleteRecordingFile } from "../lib/recordings";
import { requireOwnerPage } from "../lib/session";

// Server actions (Next.js checks their Origin header). Each one re-checks the
// session itself; none trusts the page that rendered its form.

/** Only same-site paths, so ?next= cannot send a user to another site. */
function safeNext(value: FormDataEntryValue | null): string {
  const next = typeof value === "string" ? value : "";
  return next.startsWith("/") && !next.startsWith("//") && !next.startsWith("/login")
    ? next
    : "/calls";
}

export async function loginAction(form: FormData): Promise<void> {
  const email = String(form.get("email") ?? "");
  const password = String(form.get("password") ?? "");
  const result = await login(db(), email, password);
  if (!result.ok) redirect(`/login?error=${result.reason}`);
  (await cookies()).set(SESSION_COOKIE, result.cookie, sessionCookieOptions(result.expiresAt));
  redirect(safeNext(form.get("next")));
}

export async function deleteCallAction(form: FormData): Promise<void> {
  const session = await requireOwnerPage();
  const callId = String(form.get("callId") ?? "");
  if (form.get("confirm") !== "yes") redirect(`/calls/${callId}/delete?error=confirm`);
  const result = await deleteCall(
    db(),
    session.tenantId,
    session.userId,
    callId,
    deleteRecordingFile,
  );
  if (!result) notFound();
  redirect("/calls?deleted=1");
}

async function origin(): Promise<string> {
  const h = await headers();
  const host = h.get("host") ?? "127.0.0.1:3100";
  const proto =
    h.get("x-forwarded-proto") ??
    (host.startsWith("127.0.0.1") || host.startsWith("localhost") ? "http" : "https");
  return `${proto}://${host}`;
}

export async function checkoutAction(): Promise<void> {
  const session = await requireOwnerPage();
  const billing = await getBilling(db(), session.tenantId);
  const url = await createBillingProvider().checkoutUrl({
    tenantId: session.tenantId,
    customerId: billing?.stripeCustomerId ?? null,
    origin: await origin(),
  });
  redirect(url);
}

/** Fake provider only: what a completed (or cancelled) test checkout would do. */
export async function fakeSubscriptionAction(form: FormData): Promise<void> {
  const session = await requireOwnerPage();
  if (createBillingProvider().name !== "fake") notFound();
  const cancel = form.get("status") === "canceled";
  await applySubscriptionUpdate(db(), {
    eventId: `fake_${randomUUID()}`,
    eventType: cancel ? "fake.subscription.canceled" : "fake.checkout.completed",
    tenantId: session.tenantId,
    status: cancel ? "canceled" : "active",
    customerId: null,
    userId: session.userId,
    eventCreatedAt: new Date(),
  });
  redirect(`/billing?checkout=${cancel ? "cancelled" : "success"}`);
}
