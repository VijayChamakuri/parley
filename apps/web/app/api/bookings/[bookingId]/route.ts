import { respond, sessionFromRequest } from "../../../../lib/auth";
import { viewBooking } from "../../../../lib/views";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** One booking with its phone masked. Another tenant's booking is a 404. */
export async function GET(req: Request, { params }: { params: Promise<{ bookingId: string }> }) {
  const session = await sessionFromRequest(req);
  if (!session) return respond.unauthorized();
  const { bookingId } = await params;
  const booking = await viewBooking(session, bookingId);
  return booking ? respond.json(booking) : respond.notFound();
}
