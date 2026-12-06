import { listAudit } from "@parley/db/audit";
import { getTenantInfo } from "@parley/db/dashboard";
import { db } from "../../lib/db";
import { formatDateTime } from "../../lib/format";
import { requireOwnerPage } from "../../lib/session";
import { Empty, PageTitle } from "../badge";

export const dynamic = "force-dynamic";
export const metadata = { title: "Audit log · Parley" };

/** Owners only: who did what in this tenant, newest first (ADR 0010). */
export default async function AuditPage() {
  const session = await requireOwnerPage();
  const [tenant, rows] = await Promise.all([
    getTenantInfo(db(), session.tenantId),
    listAudit(db(), session.tenantId),
  ]);
  const tz = tenant?.timeZone ?? "UTC";

  return (
    <main className="mx-auto flex max-w-4xl flex-col gap-6 px-4 py-10">
      <PageTitle
        title="Audit log"
        subtitle={`${tenant?.name ?? "Unknown tenant"} · latest ${rows.length} · times in ${tz}`}
      />
      {rows.length === 0 ? (
        <Empty>Nothing recorded yet.</Empty>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-zinc-200 text-xs uppercase tracking-wide text-zinc-500 dark:border-zinc-800">
              <tr>
                <th className="px-4 py-3 font-medium">When</th>
                <th className="px-4 py-3 font-medium">Who</th>
                <th className="px-4 py-3 font-medium">Action</th>
                <th className="px-4 py-3 font-medium">Target</th>
                <th className="px-4 py-3 font-medium">Details</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr
                  key={r.id}
                  className="border-b border-zinc-100 last:border-0 dark:border-zinc-800"
                >
                  <td className="px-4 py-3 tabular-nums">{formatDateTime(r.at, tz)}</td>
                  <td className="px-4 py-3">
                    {r.userEmail ?? (r.userId ? "deleted user" : "system")}
                  </td>
                  <td className="px-4 py-3 font-mono text-xs">{r.action}</td>
                  <td className="px-4 py-3 font-mono text-xs">
                    {r.targetType}
                    {r.targetId ? ` ${r.targetId.slice(0, 8)}` : ""}
                  </td>
                  <td className="px-4 py-3 font-mono text-xs text-zinc-500">
                    {Object.keys(r.meta).length > 0 ? JSON.stringify(r.meta) : ""}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </main>
  );
}
