import { describe, expect, it, vi } from "vitest";
import {
  createBillingProvider,
  FakeBilling,
  StripeTestBilling,
  signStripePayload,
  verifyStripeSignature,
} from "../lib/billing";

const TENANT = "00000000-0000-4000-8000-000000000001";

describe("billing providers", () => {
  it("defaults to the fake provider when the Stripe variables are empty", async () => {
    const provider = createBillingProvider({ STRIPE_SECRET_KEY: "", STRIPE_PRICE_ID_PRO: "" });
    expect(provider).toBeInstanceOf(FakeBilling);
    expect(
      await provider.checkoutUrl({ tenantId: TENANT, customerId: null, origin: "http://x" }),
    ).toBe("/billing/fake-checkout");
  });

  it("refuses a live key before any request", () => {
    const fetcher = vi.fn<typeof fetch>();
    expect(() =>
      createBillingProvider({ STRIPE_SECRET_KEY: "sk_live_x", STRIPE_PRICE_ID_PRO: "p" }, fetcher),
    ).toThrow(/test-mode/);
    expect(() => new StripeTestBilling("sk_live_x", "price_1", fetcher)).toThrow(/test-mode/);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("creates a test-mode Checkout session tagged with the tenant (injected fetch, no network)", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ url: "https://checkout.stripe.com/c/pay/cs_test_1" }));
    const provider = createBillingProvider(
      { STRIPE_SECRET_KEY: "sk_test_fixture", STRIPE_PRICE_ID_PRO: "price_pro" },
      fetcher,
    );
    const url = await provider.checkoutUrl({
      tenantId: TENANT,
      customerId: "cus_1",
      origin: "http://127.0.0.1:3100",
    });
    expect(url).toBe("https://checkout.stripe.com/c/pay/cs_test_1");
    const [endpoint, init] = fetcher.mock.calls[0] ?? [];
    expect(endpoint).toBe("https://api.stripe.com/v1/checkout/sessions");
    const headers = (init?.headers ?? {}) as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer sk_test_fixture");
    const form = new URLSearchParams(String(init?.body));
    expect(Object.fromEntries(form)).toEqual({
      mode: "subscription",
      "line_items[0][price]": "price_pro",
      "line_items[0][quantity]": "1",
      success_url: "http://127.0.0.1:3100/billing?checkout=success",
      cancel_url: "http://127.0.0.1:3100/billing?checkout=cancelled",
      client_reference_id: TENANT,
      "subscription_data[metadata][tenant_id]": TENANT,
      customer: "cus_1",
    });
  });
});

describe("Stripe webhook signatures", () => {
  it("accepts a fresh signature and rejects tampering, other secrets and old timestamps", () => {
    const now = 1_800_000_000;
    const header = signStripePayload('{"id":"evt"}', "whsec_a", now);
    expect(verifyStripeSignature('{"id":"evt"}', header, "whsec_a", now + 10)).toBe(true);
    expect(verifyStripeSignature('{"id":"evt2"}', header, "whsec_a", now)).toBe(false);
    expect(verifyStripeSignature('{"id":"evt"}', header, "whsec_b", now)).toBe(false);
    expect(verifyStripeSignature('{"id":"evt"}', header, "whsec_a", now + 301)).toBe(false);
    expect(verifyStripeSignature('{"id":"evt"}', "garbage", "whsec_a", now)).toBe(false);
    expect(verifyStripeSignature('{"id":"evt"}', header, "", now)).toBe(false);
  });
});
