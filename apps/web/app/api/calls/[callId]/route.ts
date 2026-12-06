import { respond, sessionFromRequest } from "../../../../lib/auth";
import { viewCall } from "../../../../lib/views";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** One call with phones masked. Another tenant's call is a 404, like a missing one. */
export async function GET(req: Request, { params }: { params: Promise<{ callId: string }> }) {
  const session = await sessionFromRequest(req);
  if (!session) return respond.unauthorized();
  const { callId } = await params;
  const view = await viewCall(session, callId);
  return view ? respond.json(view) : respond.notFound();
}
