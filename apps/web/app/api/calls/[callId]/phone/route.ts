import { respond, sessionFromRequest } from "../../../../../lib/auth";
import { revealCallerPhone } from "../../../../../lib/views";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Owners only: the caller's full number, with a phone_reveal audit row. */
export async function GET(req: Request, { params }: { params: Promise<{ callId: string }> }) {
  const session = await sessionFromRequest(req);
  if (!session) return respond.unauthorized();
  if (session.role !== "owner") return respond.forbidden();
  const { callId } = await params;
  const phone = await revealCallerPhone(session, callId);
  return phone ? respond.json({ callerPhone: phone }) : respond.notFound();
}
