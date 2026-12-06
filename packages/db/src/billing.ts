import type { Plan, SubscriptionStatus } from "@parley/shared";
import { writeAudit } from "./audit";
import type { Sql } from "./client";
import { withTenantSql } from "./tenant";

// Billing state per tenant (ADR 0010). Stripe runs in test mode only; the web
// app's BillingProvider talks to Stripe, and this module records what its
// webhook reports. Usage is counted here and shown, not reported to Stripe.

export type { Plan, SubscriptionStatus };

export interface BillingState {
  plan: Plan;
  subscriptionStatus: SubscriptionStatus | null;
  stripeCustomerId: string | null;
}

/** A subscription that is active or trialing is pro; anything else is free. */
export function planFor(status: SubscriptionStatus | null): Plan {
  return status === "active" || status === "trialing" ? "pro" : "free";
}

export async function getBilling(sql: Sql, tenantId: string): Promise<BillingState | null> {
  return withTenantSql(sql, tenantId, async (tx) => {
    const [row] = await tx<BillingState[]>`
      select plan, subscription_status as "subscriptionStatus",
             stripe_customer_id as "stripeCustomerId"
      from tenants where id = ${tenantId}`;
    return row ?? null;
  });
}

export interface SubscriptionUpdate {
  eventId: string;
  eventType: string;
  tenantId: string;
  status: SubscriptionStatus;
  customerId: string | null;
  /** The owner who acted (fake checkout), or null for a webhook. */
  userId?: string | null;
  /** Stripe's `created` time for the event; an event older than the last applied one is ignored. */
  eventCreatedAt: Date;
}

export type ApplyResult = "applied" | "duplicate" | "stale" | "unknown_tenant";

/**
 * Record a subscription change once per event id: a redelivered event changes
 * nothing. Stripe does not deliver events in order, so an event created
 * before the last applied one is recorded but changes nothing ("stale", M6).
 * Writes a billing_change audit row with codes only.
 */
export async function applySubscriptionUpdate(
  sql: Sql,
  update: SubscriptionUpdate,
): Promise<ApplyResult> {
  return withTenantSql(sql, update.tenantId, async (tx) => {
    // Row lock: concurrent deliveries for one tenant apply one at a time.
    const [tenant] = await tx<{ id: string; last: Date | null }[]>`
      select id, subscription_event_at as last from tenants
      where id = ${update.tenantId} for update`;
    if (!tenant) return "unknown_tenant";
    const inserted = await tx`
      insert into stripe_events (event_id, tenant_id, type, event_created_at)
      values (${update.eventId}, ${update.tenantId}, ${update.eventType}, ${update.eventCreatedAt})
      on conflict (event_id) do nothing`;
    if (inserted.count === 0) return "duplicate";
    if (tenant.last && update.eventCreatedAt < tenant.last) return "stale";
    const plan = planFor(update.status);
    await tx`
      update tenants
      set subscription_status = ${update.status}, plan = ${plan},
          subscription_event_at = ${update.eventCreatedAt},
          stripe_customer_id = coalesce(${update.customerId}, stripe_customer_id)
      where id = ${update.tenantId}`;
    await writeAudit(tx, {
      tenantId: update.tenantId,
      userId: update.userId ?? null,
      action: "billing_change",
      targetType: "tenant",
      targetId: update.tenantId,
      meta: { eventType: update.eventType, status: update.status, plan },
    });
    return "applied";
  });
}

export interface MonthlyUsage {
  /** YYYY-MM in the tenant's time zone. */
  month: string;
  calls: number;
  /** Each ended call rounded up to whole minutes, then summed. */
  minutes: number;
}

/** Call minutes per month (tenant time zone), newest first. Not reported to Stripe. */
export async function monthlyUsage(
  sql: Sql,
  tenantId: string,
  months = 6,
): Promise<MonthlyUsage[]> {
  return withTenantSql(sql, tenantId, async (tx) => [
    ...(await tx<MonthlyUsage[]>`
      select to_char(c.started_at at time zone t.timezone, 'YYYY-MM') as month,
             count(*)::int as calls,
             coalesce(sum(ceil(extract(epoch from c.ended_at - c.started_at) / 60)), 0)::int as minutes
      from calls c join tenants t on t.id = c.tenant_id
      where c.tenant_id = ${tenantId} and c.ended_at is not null
      group by 1
      order by 1 desc
      limit ${months}`),
  ]);
}
