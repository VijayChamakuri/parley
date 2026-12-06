import Link from "next/link";
import { notFound } from "next/navigation";
import { createBillingProvider } from "../../../lib/billing";
import { requireOwnerPage } from "../../../lib/session";
import { fakeSubscriptionAction } from "../../actions";
import { PageTitle } from "../../badge";

export const dynamic = "force-dynamic";
export const metadata = { title: "Fake checkout · Parley" };

/** The fake provider's checkout: no Stripe, no card. Gone when Stripe test mode is on. */
export default async function FakeCheckoutPage() {
  await requireOwnerPage();
  if (createBillingProvider().name !== "fake") notFound();
  return (
    <main className="mx-auto flex max-w-xl flex-col gap-6 px-4 py-10">
      <Link href="/billing" className="text-sm text-zinc-500 hover:underline">
        Billing
      </Link>
      <PageTitle title="Fake checkout" subtitle="No Stripe account and no card involved" />
      <p className="text-sm">
        The fake billing provider stands in for Stripe Checkout. Choose what the subscription event
        would report; it is applied like a webhook event and recorded in the audit log.
      </p>
      <div className="flex gap-3">
        <form action={fakeSubscriptionAction}>
          <input type="hidden" name="status" value="active" />
          <button
            type="submit"
            className="rounded-full bg-zinc-900 px-5 py-2.5 text-sm font-medium text-white dark:bg-zinc-100 dark:text-zinc-900"
          >
            Complete checkout
          </button>
        </form>
        <form action={fakeSubscriptionAction}>
          <input type="hidden" name="status" value="canceled" />
          <button type="submit" className="rounded-full px-5 py-2.5 text-sm underline">
            Cancel subscription
          </button>
        </form>
      </div>
    </main>
  );
}
