import { getCallDetail, getTenantInfo } from "@parley/db/dashboard";
import Link from "next/link";
import { notFound } from "next/navigation";
import { db } from "../../../../lib/db";
import { formatDateTime } from "../../../../lib/format";
import { requireOwnerPage } from "../../../../lib/session";
import { deleteCallAction } from "../../../actions";
import { PageTitle } from "../../../badge";

export const dynamic = "force-dynamic";
export const metadata = { title: "Delete call · Parley" };

/** The confirm step before an owner deletes a call (docs/retention.md). */
export default async function DeleteCallPage({
  params,
  searchParams,
}: {
  params: Promise<{ callId: string }>;
  searchParams: Promise<{ error?: string }>;
}) {
  const session = await requireOwnerPage();
  const { callId } = await params;
  const { error } = await searchParams;
  const detail = await getCallDetail(db(), session.tenantId, callId);
  if (!detail) notFound();
  const tenant = await getTenantInfo(db(), session.tenantId);
  const when = formatDateTime(detail.call.startedAt, tenant?.timeZone ?? "UTC");

  return (
    <main className="mx-auto flex max-w-xl flex-col gap-6 px-4 py-10">
      <Link href={`/calls/${callId}`} className="text-sm text-zinc-500 hover:underline">
        Back to the call
      </Link>
      <PageTitle title="Delete this call?" subtitle={`Call ${when}`} />
      <p className="text-sm">
        This permanently deletes the transcript ({detail.turns.length} turns)
        {detail.recording ? ", the recording" : ""} and the texts sent for its bookings. Bookings
        stay on the calendar without a link to the call. It cannot be undone.
      </p>
      {error === "confirm" && (
        <p role="alert" className="text-sm text-red-700 dark:text-red-400">
          Tick the box to confirm.
        </p>
      )}
      <form action={deleteCallAction} className="flex flex-col gap-4">
        <input type="hidden" name="callId" value={callId} />
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" name="confirm" value="yes" required />I understand this cannot be
          undone.
        </label>
        <button
          type="submit"
          className="self-start rounded-full bg-red-700 px-5 py-2.5 text-sm font-medium text-white hover:bg-red-600"
        >
          Delete permanently
        </button>
      </form>
    </main>
  );
}
