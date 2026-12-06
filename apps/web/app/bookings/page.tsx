import { type BookingView, getTenantInfo, listBookings } from "@parley/db/dashboard";
import { maskedPhone } from "@parley/shared";
import Link from "next/link";
import { db } from "../../lib/db";
import { formatDateTime, formatTime } from "../../lib/format";
import { requirePageSession } from "../../lib/session";
import { Badge, Empty, PageTitle } from "../badge";

export const dynamic = "force-dynamic";
export const metadata = { title: "Bookings · Parley" };

function BookingTable({ bookings, tz }: { bookings: BookingView[]; tz: string }) {
  return (
    <div className="overflow-x-auto rounded-xl border border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900">
      <table className="w-full text-left text-sm">
        <thead className="border-b border-zinc-200 text-xs uppercase tracking-wide text-zinc-500 dark:border-zinc-800">
          <tr>
            <th className="px-4 py-3 font-medium">When</th>
            <th className="px-4 py-3 font-medium">Service</th>
            <th className="px-4 py-3 font-medium">Customer</th>
            <th className="px-4 py-3 font-medium">Status</th>
            <th className="px-4 py-3 font-medium">Call</th>
          </tr>
        </thead>
        <tbody>
          {bookings.map((b) => (
            <tr key={b.id} className="border-b border-zinc-100 last:border-0 dark:border-zinc-800">
              <td className="px-4 py-3 tabular-nums">
                {formatDateTime(b.startAt, tz)} to {formatTime(b.endAt, tz)}
              </td>
              <td className="px-4 py-3">{b.service}</td>
              <td className="px-4 py-3">
                {b.customerName}
                <div className="text-xs tabular-nums text-zinc-500">
                  {maskedPhone(b.customerPhone)}
                </div>
              </td>
              <td className="px-4 py-3">
                <Badge tone={b.status === "confirmed" ? "good" : "neutral"}>{b.status}</Badge>
              </td>
              <td className="px-4 py-3">
                {b.callId ? (
                  <Link href={`/calls/${b.callId}`} className="hover:underline">
                    view
                  </Link>
                ) : (
                  <span className="text-zinc-400">—</span>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default async function BookingsPage() {
  const session = await requirePageSession();
  const tenant = await getTenantInfo(db(), session.tenantId);
  const { upcoming, past } = await listBookings(db(), session.tenantId, new Date());
  const tz = tenant?.timeZone ?? "UTC";

  return (
    <main className="mx-auto flex max-w-4xl flex-col gap-8 px-4 py-10">
      <PageTitle
        title="Bookings"
        subtitle={`${tenant?.name ?? "Unknown tenant"} · times in ${tz}`}
      />
      <section className="flex flex-col gap-3">
        <h2 className="text-sm font-medium text-zinc-500">Upcoming</h2>
        {upcoming.length === 0 ? (
          <Empty>No upcoming bookings.</Empty>
        ) : (
          <BookingTable bookings={upcoming} tz={tz} />
        )}
      </section>
      <section className="flex flex-col gap-3">
        <h2 className="text-sm font-medium text-zinc-500">Past</h2>
        {past.length === 0 ? (
          <Empty>No past bookings.</Empty>
        ) : (
          <BookingTable bookings={past} tz={tz} />
        )}
      </section>
    </main>
  );
}
