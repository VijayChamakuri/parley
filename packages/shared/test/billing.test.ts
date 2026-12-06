import { describe, expect, it } from "vitest";
import { billingMode, billingUpdateFrom, stripeEventSchema } from "../src/billing";

const TENANT = "00000000-0000-4000-8000-000000000001";

describe("billing mode (Stripe test mode only)", () => {
  it("uses the fake provider when the Stripe variables are empty or unset", () => {
    expect(billingMode({})).toBe("fake");
    expect(billingMode({ STRIPE_SECRET_KEY: "", STRIPE_PRICE_ID_PRO: "" })).toBe("fake");
  });

  it("uses Stripe only for a test-mode key with a price", () => {
    expect(billingMode({ STRIPE_SECRET_KEY: "sk_test_abc", STRIPE_PRICE_ID_PRO: "price_1" })).toBe(
      "stripe",
    );
    expect(() => billingMode({ STRIPE_SECRET_KEY: "sk_test_abc" })).toThrow(/STRIPE_PRICE_ID_PRO/);
  });

  it.each([
    ["a live secret key", "sk_live_abc123"],
    ["a live restricted key", "rk_live_abc123"],
    ["a test restricted key", "rk_test_abc123"],
    ["a publishable key", "pk_test_abc123"],
    ["garbage", "hello"],
  ])("refuses %s without printing it", (_label, key) => {
    let message = "";
    try {
      billingMode({ STRIPE_SECRET_KEY: key, STRIPE_PRICE_ID_PRO: "price_1" });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/test-mode/);
    expect(message).not.toContain(key);
  });
});

describe("Stripe events", () => {
  const subscription = (type: string, status: string, livemode = false) => ({
    id: "evt_1",
    type,
    livemode,
    created: 1_800_000_000,
    data: { object: { customer: "cus_1", status, metadata: { tenant_id: TENANT } } },
  });

  it("maps subscription events to a status, and deleted to canceled", () => {
    const update = (e: object) => billingUpdateFrom(stripeEventSchema.parse(e));
    expect(update(subscription("customer.subscription.updated", "past_due"))).toMatchObject({
      tenantId: TENANT,
      status: "past_due",
      customerId: "cus_1",
      eventCreatedAt: new Date(1_800_000_000_000),
    });
    expect(update(subscription("customer.subscription.deleted", "active"))?.status).toBe(
      "canceled",
    );
  });

  it("maps a paid subscription checkout to active, and ignores other checkouts", () => {
    const checkout = (payment_status: string) =>
      stripeEventSchema.parse({
        id: "evt_2",
        type: "checkout.session.completed",
        livemode: false,
        created: 1_800_000_000,
        data: {
          object: {
            client_reference_id: TENANT,
            customer: "cus_2",
            mode: "subscription",
            payment_status,
          },
        },
      });
    expect(billingUpdateFrom(checkout("paid"))).toMatchObject({
      status: "active",
      tenantId: TENANT,
    });
    expect(billingUpdateFrom(checkout("unpaid"))).toBeNull();
  });

  it("rejects live-mode events and events without a tenant", () => {
    expect(
      stripeEventSchema.safeParse(subscription("customer.subscription.updated", "active", true))
        .success,
    ).toBe(false);
    const noTenant = subscription("customer.subscription.updated", "active");
    noTenant.data.object.metadata = {} as never;
    expect(stripeEventSchema.safeParse(noTenant).success).toBe(false);
  });
});
