import { BENCH_REPORTS, gatewayStatus, LOAD_REPORTS, lastCommittedDate } from "../../lib/status";
import { Badge, PageTitle } from "../badge";

export const dynamic = "force-dynamic";
export const metadata = { title: "Status · Parley" };

// Public (no login; the proxy lets /status through) and local only: counts
// and dates, no tenant or caller data.
const GATEWAY_URL =
  process.env.GATEWAY_INTERNAL_URL ??
  process.env.NEXT_PUBLIC_GATEWAY_URL ??
  "http://localhost:8788";

export default async function StatusPage() {
  const gateway = await gatewayStatus(GATEWAY_URL);
  const bench = lastCommittedDate(BENCH_REPORTS);
  const load = lastCommittedDate(LOAD_REPORTS);
  const state = !gateway.reachable
    ? { label: "Unreachable", tone: "bad" as const }
    : gateway.draining
      ? { label: "Draining", tone: "warn" as const }
      : gateway.ready
        ? { label: "Ready", tone: "good" as const }
        : { label: "Not ready", tone: "bad" as const };

  return (
    <main className="mx-auto flex max-w-xl flex-col gap-6 px-4 py-10">
      <PageTitle title="Status" subtitle="This local Parley gateway" />
      <dl className="grid grid-cols-[max-content_1fr] gap-x-6 gap-y-3 text-sm">
        <dt className="text-zinc-500">Gateway</dt>
        <dd>
          <Badge tone={state.tone}>{state.label}</Badge>
        </dd>
        <dt className="text-zinc-500">Draining</dt>
        <dd>{gateway.reachable ? (gateway.draining ? "yes" : "no") : "—"}</dd>
        <dt className="text-zinc-500">Active calls</dt>
        <dd className="tabular-nums">{gateway.activeCalls ?? "—"}</dd>
        <dt className="text-zinc-500">Last bench report committed</dt>
        <dd className="tabular-nums">{bench ?? "none"}</dd>
        <dt className="text-zinc-500">Last load report committed</dt>
        <dd className="tabular-nums">{load ?? "none"}</dd>
      </dl>
      <p className="text-xs text-zinc-500">
        Local status only: there is no hosted status page. Numbers come from the gateway&apos;s
        /readyz and the committed reports in results/.
      </p>
    </main>
  );
}
