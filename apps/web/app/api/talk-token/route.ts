import { createTalkToken } from "@parley/shared/talk-token";
import { respond, sessionFromRequest } from "../../../lib/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * A 60-second token for the /talk WebSocket (M6): the gateway runs the call
 * as the signed-in user's tenant. Null without TALK_TOKEN_SECRET, which only
 * a development gateway accepts (as the demo tenant).
 */
export async function GET(req: Request) {
  const session = await sessionFromRequest(req);
  if (!session) return respond.unauthorized();
  const secret = process.env.TALK_TOKEN_SECRET;
  return respond.json({ token: secret ? createTalkToken(session.tenantId, secret) : null });
}
