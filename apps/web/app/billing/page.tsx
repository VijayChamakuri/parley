import { getBilling, monthlyUsage } from "@parley/db/billing";
import { getTenantInfo } from "@parley/db/dashboard";
import { createBillingProvider } from "../../lib/billing";
import { db } from "../../lib/db";
import { requireOwnerPage } from "../../lib/session";
import { checkoutAction } from "../actions";
import { Badge, Empty, PageTitle } from "../badge";

export const dynamic = "force-dynamic";
export const metadata = { title: "Billing · Parley" };

const NOTES: Record<string, string> = {
  success: "Checkout finished. The plan updates when the subscription event arrives.",
  cancelled: "Checkout was cancelled.",
};

/** Owners only: plan, a test-mode checkout for pro, and call minutes per month. */
export default async function BillingPage({
  searchParams,
}: {
  searchParams: Promise<{ checkout?: string }>;
}) {
  const session = await requireOwnerPage();
  const { checkout } = await searchParams;
  const provider = createBillingProvider();
  const [tenant, billing, usage] = await Promise.all([
    getTenantInfo(db(), session.tenantId),
    getBilling(db(), session.tenantId),
    monthlyUsage(db(), session.tenantId),
  ]);
  const plan = billing?.plan ?? "free";

  return (
    <main className="mx-auto flex max-w-3xl flex-col gap-8 px-4 py-10">
      <PageTitle
        title="Billing"
        subtitle={`${tenant?.name ?? "Unknown tenant"} · ${
          provider.name === "fake" ? "fake billing (no Stripe)" : "Stripe test mode"
        }`}
      />
      {checkout && NOTES[checkout] && <p className="text-sm text-zinc-500">{NOTES[checkout]}</p>}
      <section className="flex flex-col gap-3">
        <h2 className="text-sm font-medium text-zinc-500">Plan</h2>
        <div className="flex flex-wrap items-center gap-3">
          <Badge tone={plan === "pro" ? "good" : "neutral"}>{plan}</Badge>
          <span className="text-sm text-zinc-500">
            Subscription: {billing?.subscriptionStatus ?? "none"}
          </span>
        </div>
        {plan !== "pro" && (
          <form action={checkoutAction}>
            <button
              type="submit"
              className="rounded-full bg-zinc-900 px-5 py-2.5 text-sm font-medium text-white hover:bg-zinc-700 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-300"
            >
              Upgrade to pro ({provider.name === "fake" ? "fake checkout" : "test-mode checkout"})
            </button>
          </form>
        )}
        <p className="text-xs text-zinc-500">
          Test mode only: live Stripe keys are refused at startup and no card is ever charged.
        </p>
      </section>
      <section className="flex flex-col gap-3">
        <h2 className="text-sm font-medium text-zinc-500">Call minutes</h2>
        {usage.length === 0 ? (
          <Empty>No finished calls yet.</Empty>
        ) : (
          <table className="w-full max-w-sm text-left text-sm">
            <thead className="text-xs uppercase tracking-wide text-zinc-500">
              <tr>
                <th className="py-2 font-medium">Month</th>
                <th className="py-2 text-right font-medium">Calls</th>
                <th className="py-2 text-right font-medium">Minutes</th>
              </tr>
            </thead>
            <tbody>
              {usage.map((u) => (
                <tr key={u.month} className="border-t border-zinc-100 dark:border-zinc-800">
                  <td className="py-2 tabular-nums">{u.month}</td>
                  <td className="py-2 text-right tabular-nums">{u.calls}</td>
                  <td className="py-2 text-right tabular-nums">{u.minutes}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <p className="text-xs text-zinc-500">
          Each finished call counts in whole minutes, rounded up. Usage is shown here and not
          reported to Stripe.
        </p>
      </section>
    </main>
  );
}
