import { createHmac, timingSafeEqual } from "node:crypto";
import { billingMode } from "@parley/shared";

// Billing providers (ADR 0010). The fake is the default and is used by tests
// and CI; the Stripe provider runs only with a test-mode key (billingMode
// refuses anything else). Nothing here reports usage to Stripe.

export interface CheckoutInput {
  tenantId: string;
  customerId: string | null;
  /** The dashboard's origin, for the success and cancel URLs. */
  origin: string;
}

export interface BillingProvider {
  readonly name: "fake" | "stripe";
  /** Where to send an owner to subscribe to pro. */
  checkoutUrl(input: CheckoutInput): Promise<string>;
}

/** No network: checkout is a local page that applies a fake subscription. */
export class FakeBilling implements BillingProvider {
  readonly name = "fake";
  async checkoutUrl(): Promise<string> {
    return "/billing/fake-checkout";
  }
}

const STRIPE_API = "https://api.stripe.com/v1";

/** Stripe Checkout in test mode, over the REST API with an injectable fetch. */
export class StripeTestBilling implements BillingProvider {
  readonly name = "stripe";

  constructor(
    private readonly secretKey: string,
    private readonly priceId: string,
    private readonly fetcher: typeof fetch = fetch,
  ) {
    if (!secretKey.startsWith("sk_test_")) {
      throw new Error("StripeTestBilling refuses keys that are not test-mode (sk_test_...)");
    }
  }

  async checkoutUrl({ tenantId, customerId, origin }: CheckoutInput): Promise<string> {
    const form = new URLSearchParams({
      mode: "subscription",
      "line_items[0][price]": this.priceId,
      "line_items[0][quantity]": "1",
      success_url: `${origin}/billing?checkout=success`,
      cancel_url: `${origin}/billing?checkout=cancelled`,
      client_reference_id: tenantId,
      // Subscription events carry this back, so the webhook knows the tenant.
      "subscription_data[metadata][tenant_id]": tenantId,
    });
    if (customerId) form.set("customer", customerId);
    const res = await this.fetcher(`${STRIPE_API}/checkout/sessions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.secretKey}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: form,
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`Stripe checkout failed with HTTP ${res.status}`);
    const body = (await res.json()) as { url?: unknown };
    if (typeof body.url !== "string" || !body.url.startsWith("https://")) {
      throw new Error("Stripe checkout returned no URL");
    }
    return body.url;
  }
}

/** The provider the environment selects. Throws on a live or malformed key. */
export function createBillingProvider(
  env: Record<string, string | undefined> = process.env,
  fetcher: typeof fetch = fetch,
): BillingProvider {
  if (billingMode(env) === "fake") return new FakeBilling();
  return new StripeTestBilling(env.STRIPE_SECRET_KEY ?? "", env.STRIPE_PRICE_ID_PRO ?? "", fetcher);
}

/** Stripe's default tolerance for a webhook timestamp. */
export const WEBHOOK_TOLERANCE_S = 300;

/**
 * Verify a Stripe-Signature header ("t=TIMESTAMP,v1=HEX[,v1=HEX]"): HMAC-SHA256
 * of "TIMESTAMP.PAYLOAD" with the endpoint secret, compared in constant time,
 * within WEBHOOK_TOLERANCE_S of now.
 */
export function verifyStripeSignature(
  payload: string,
  header: string | null,
  secret: string,
  nowS = Math.floor(Date.now() / 1000),
): boolean {
  if (!header || !secret) return false;
  let timestamp: number | null = null;
  const signatures: string[] = [];
  for (const part of header.split(",")) {
    const [key, value] = part.split("=", 2);
    if (key === "t" && value && /^\d+$/.test(value)) timestamp = Number(value);
    if (key === "v1" && value && /^[0-9a-f]{64}$/.test(value)) signatures.push(value);
  }
  if (timestamp === null || signatures.length === 0) return false;
  if (Math.abs(nowS - timestamp) > WEBHOOK_TOLERANCE_S) return false;
  const expected = createHmac("sha256", secret).update(`${timestamp}.${payload}`).digest();
  return signatures.some((sig) => timingSafeEqual(Buffer.from(sig, "hex"), expected));
}

/** A Stripe-Signature header for a payload; used by tests and local webhook checks. */
export function signStripePayload(
  payload: string,
  secret: string,
  nowS = Math.floor(Date.now() / 1000),
): string {
  const sig = createHmac("sha256", secret).update(`${nowS}.${payload}`).digest("hex");
  return `t=${nowS},v1=${sig}`;
}
