import { z } from "zod";

// Billing (ADR 0010): Stripe in test mode only. Empty Stripe variables mean
// the fake provider (the default, used by tests and CI). A key that is not a
// test-mode secret key (sk_test_...) is refused, so a live key can never
// charge anyone from this code.

export const PLANS = ["free", "pro"] as const;
export const planSchema = z.enum(PLANS);
export type Plan = z.infer<typeof planSchema>;

export const SUBSCRIPTION_STATUSES = [
  "incomplete",
  "incomplete_expired",
  "trialing",
  "active",
  "past_due",
  "canceled",
  "unpaid",
  "paused",
] as const;
export const subscriptionStatusSchema = z.enum(SUBSCRIPTION_STATUSES);
export type SubscriptionStatus = z.infer<typeof subscriptionStatusSchema>;

export type BillingMode = "fake" | "stripe";

export class BillingConfigError extends Error {
  override name = "BillingConfigError";
}

const blank = (v: string | undefined) => v === undefined || v === "";

/**
 * Which billing provider the env selects. Throws, naming the variable but
 * never its value, for a live or unrecognised key, or for a test key without
 * its price.
 */
export function billingMode(env: Record<string, string | undefined>): BillingMode {
  const key = env.STRIPE_SECRET_KEY;
  if (blank(key)) return "fake";
  if (!key?.startsWith("sk_test_")) {
    throw new BillingConfigError(
      "STRIPE_SECRET_KEY must be a Stripe test-mode secret key (sk_test_...). Live keys are refused.",
    );
  }
  if (blank(env.STRIPE_PRICE_ID_PRO)) {
    throw new BillingConfigError("STRIPE_PRICE_ID_PRO is required with STRIPE_SECRET_KEY");
  }
  return "stripe";
}

const tenantId = z.uuid();

/** The Stripe event fields Parley reads; everything else is ignored. */
export const stripeEventSchema = z.discriminatedUnion("type", [
  z.object({
    id: z.string().min(1),
    type: z.literal("checkout.session.completed"),
    livemode: z.literal(false),
    /** Unix seconds when Stripe created the event. */
    created: z.number().int().nonnegative(),
    data: z.object({
      object: z.object({
        client_reference_id: tenantId,
        customer: z.string().nullable(),
        mode: z.string(),
        payment_status: z.string(),
      }),
    }),
  }),
  z.object({
    id: z.string().min(1),
    type: z.enum([
      "customer.subscription.created",
      "customer.subscription.updated",
      "customer.subscription.deleted",
    ]),
    livemode: z.literal(false),
    created: z.number().int().nonnegative(),
    data: z.object({
      object: z.object({
        customer: z.string().nullable(),
        status: subscriptionStatusSchema,
        metadata: z.object({ tenant_id: tenantId }),
      }),
    }),
  }),
]);
export type StripeEvent = z.infer<typeof stripeEventSchema>;

export interface BillingUpdate {
  eventId: string;
  eventType: string;
  tenantId: string;
  status: SubscriptionStatus;
  customerId: string | null;
  /** When Stripe created the event; used to ignore out-of-order deliveries. */
  eventCreatedAt: Date;
}

/** What a Stripe event changes, or null for an event Parley does not act on. */
export function billingUpdateFrom(event: StripeEvent): BillingUpdate | null {
  if (event.type === "checkout.session.completed") {
    const s = event.data.object;
    if (s.mode !== "subscription" || s.payment_status !== "paid") return null;
    return {
      eventId: event.id,
      eventType: event.type,
      tenantId: s.client_reference_id,
      status: "active",
      customerId: s.customer,
      eventCreatedAt: new Date(event.created * 1000),
    };
  }
  const sub = event.data.object;
  return {
    eventId: event.id,
    eventType: event.type,
    tenantId: sub.metadata.tenant_id,
    status: event.type === "customer.subscription.deleted" ? "canceled" : sub.status,
    customerId: sub.customer,
    eventCreatedAt: new Date(event.created * 1000),
  };
}
