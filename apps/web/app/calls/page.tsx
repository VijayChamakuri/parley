import { getTenantInfo, listCalls } from "@parley/db/dashboard";
import Link from "next/link";
import { db } from "../../lib/db";
import { formatDateTime, formatDuration, outcomeDisplay } from "../../lib/format";
import { requirePageSession } from "../../lib/session";
import { Badge, Empty, PageTitle } from "../badge";

export const dynamic = "force-dynamic";
export const metadata = { title: "Calls · Parley" };

export default async function CallsPage({
  searchParams,
}: {
  searchParams: Promise<{ deleted?: string; outcome?: string }>;
}) {
  const session = await requirePageSession();
  const { deleted, outcome: filter } = await searchParams;
  const voicemailsOnly = filter === "voicemail";
  const tenant = await getTenantInfo(db(), session.tenantId);
  const calls = await listCalls(
    db(),
    session.tenantId,
    100,
    voicemailsOnly ? { outcome: "voicemail" } : {},
  );
  const tz = tenant?.timeZone ?? "UTC";

  return (
    <main className="mx-auto flex max-w-4xl flex-col gap-6 px-4 py-10">
      <PageTitle title="Calls" subtitle={`${tenant?.name ?? "Unknown tenant"} · times in ${tz}`} />
      {deleted && <p className="text-sm text-zinc-500">The call and its recording were deleted.</p>}
      <nav className="flex gap-4 text-sm" aria-label="Filter calls">
        <Link
          href="/calls"
          className={voicemailsOnly ? "text-zinc-500 hover:underline" : "font-medium underline"}
        >
          All calls
        </Link>
        <Link
          href="/calls?outcome=voicemail"
          className={voicemailsOnly ? "font-medium underline" : "text-zinc-500 hover:underline"}
        >
          Voicemails
        </Link>
      </nav>
      {calls.length === 0 ? (
        <Empty>
          No calls yet. Talk to the receptionist on{" "}
          <Link className="underline" href="/talk">
            /talk
          </Link>
          .
        </Empty>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-zinc-200 text-xs uppercase tracking-wide text-zinc-500 dark:border-zinc-800">
              <tr>
                <th className="px-4 py-3 font-medium">Started</th>
                <th className="px-4 py-3 font-medium">Channel</th>
                <th className="px-4 py-3 font-medium">Caller</th>
                <th className="px-4 py-3 font-medium">Duration</th>
                <th className="px-4 py-3 font-medium">Turns</th>
                <th className="px-4 py-3 font-medium">Outcome</th>
              </tr>
            </thead>
            <tbody>
              {calls.map((c) => {
                const outcome = outcomeDisplay(c.outcome, c.status);
                return (
                  <tr
                    key={c.id}
                    className="border-b border-zinc-100 last:border-0 dark:border-zinc-800"
                  >
                    <td className="px-4 py-3">
                      <Link href={`/calls/${c.id}`} className="font-medium hover:underline">
                        {formatDateTime(c.startedAt, tz)}
                      </Link>
                    </td>
                    <td className="px-4 py-3 text-zinc-600 dark:text-zinc-400">{c.channel}</td>
                    <td className="px-4 py-3 tabular-nums">
                      {c.callerLastFour ? `•••• ${c.callerLastFour}` : "—"}
                    </td>
                    <td className="px-4 py-3 tabular-nums">{formatDuration(c.durationMs)}</td>
                    <td className="px-4 py-3 tabular-nums">{c.turnCount}</td>
                    <td className="px-4 py-3">
                      <Badge tone={outcome.tone}>{outcome.label}</Badge>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </main>
  );
}
