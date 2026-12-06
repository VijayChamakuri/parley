import { audit } from "@parley/db/audit";
import type { SessionUser } from "@parley/db/auth";
import {
  type BookingView,
  type CallDetail,
  getBooking,
  getCallDetail,
  getCallerPhone,
} from "@parley/db/dashboard";
import { maskedPhone, redactPii } from "@parley/shared";
import { db } from "./db";

// What the dashboard shows (ADR 0010). Phones are masked everywhere except an
// owner's explicit reveal on the call page, which writes an audit row.
// Transcripts and text bodies are shown through redactPii.

export interface CallView extends CallDetail {
  /** The caller's full number: only after an owner's reveal. */
  revealedPhone: string | null;
}

function maskBooking(b: BookingView): BookingView {
  return { ...b, customerPhone: maskedPhone(b.customerPhone) };
}

/**
 * A call for the signed-in user, or null when it is not their tenant's (the
 * caller shows a 404). Viewing writes a call_view audit row; reveal (owners
 * only) also returns the full caller number and writes phone_reveal.
 */
export async function viewCall(
  session: SessionUser,
  callId: string,
  options: { reveal?: boolean } = {},
): Promise<CallView | null> {
  const detail = await getCallDetail(db(), session.tenantId, callId);
  if (!detail) return null;
  await audit(db(), {
    tenantId: session.tenantId,
    userId: session.userId,
    action: "call_view",
    targetType: "call",
    targetId: callId,
  });
  const revealedPhone =
    options.reveal && session.role === "owner" ? await revealCallerPhone(session, callId) : null;
  return {
    ...detail,
    turns: detail.turns.map((t) => ({ ...t, text: redactPii(t.text) })),
    bookings: detail.bookings.map(maskBooking),
    sms: detail.sms.map((m) => ({
      ...m,
      toPhone: maskedPhone(m.toPhone),
      body: redactPii(m.body),
    })),
    revealedPhone,
  };
}

/** The full caller number for an owner, audited; null for staff or another tenant's call. */
export async function revealCallerPhone(
  session: SessionUser,
  callId: string,
): Promise<string | null> {
  if (session.role !== "owner") return null;
  const row = await getCallerPhone(db(), session.tenantId, callId);
  if (!row?.callerPhone) return null;
  await audit(db(), {
    tenantId: session.tenantId,
    userId: session.userId,
    action: "phone_reveal",
    targetType: "call",
    targetId: callId,
  });
  return row.callerPhone;
}

/** One booking with its phone masked, or null when it is not the user's tenant's. */
export async function viewBooking(
  session: SessionUser,
  bookingId: string,
): Promise<BookingView | null> {
  const booking = await getBooking(db(), session.tenantId, bookingId);
  return booking ? maskBooking(booking) : null;
}
