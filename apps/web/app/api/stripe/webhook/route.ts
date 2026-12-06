import { applySubscriptionUpdate } from "@parley/db/billing";
import { billingUpdateFrom, stripeEventSchema } from "@parley/shared";
import { respond } from "../../../../lib/auth";
import { verifyStripeSignature } from "../../../../lib/billing";
import { db } from "../../../../lib/db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Stripe webhook (test mode). No session: the Stripe-Signature header,
 * checked against STRIPE_WEBHOOK_SECRET, is the authentication. Each event id
 * is applied once (stripe_events), and each change writes an audit row.
 */
export async function POST(req: Request) {
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret) return respond.notFound();
  const payload = await req.text();
  if (!verifyStripeSignature(payload, req.headers.get("stripe-signature"), secret)) {
    return respond.json({ error: "bad_signature" }, 400);
  }
  let json: unknown;
  try {
    json = JSON.parse(payload);
  } catch {
    return respond.json({ error: "bad_payload" }, 400);
  }
  // Acknowledge events Parley does not act on, so Stripe stops retrying them.
  const event = stripeEventSchema.safeParse(json);
  if (!event.success) return respond.json({ received: true, result: "ignored" });
  const update = billingUpdateFrom(event.data);
  if (!update) return respond.json({ received: true, result: "ignored" });
  const result = await applySubscriptionUpdate(db(), update);
  return respond.json({ received: true, result });
}
