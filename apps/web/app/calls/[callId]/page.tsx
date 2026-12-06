import { getTenantInfo } from "@parley/db/dashboard";
import Link from "next/link";
import { notFound } from "next/navigation";
import { db } from "../../../lib/db";
import {
  endReasonNote,
  formatDateTime,
  formatDuration,
  formatMs,
  formatTime,
  outcomeDisplay,
  voicemailReasonText,
} from "../../../lib/format";
import { requirePageSession } from "../../../lib/session";
import { viewCall } from "../../../lib/views";
import { Badge, Empty, PageTitle } from "../../badge";

export const dynamic = "force-dynamic";
export const metadata = { title: "Call · Parley" };

export default async function CallPage({
  params,
  searchParams,
}: {
  params: Promise<{ callId: string }>;
  searchParams: Promise<{ reveal?: string }>;
}) {
  const session = await requirePageSession();
  const { callId } = await params;
  const { reveal } = await searchParams;
  const owner = session.role === "owner";
  // Viewing is audited (call_view); an owner's reveal is audited too (phone_reveal).
  const detail = await viewCall(session, callId, { reveal: owner && reveal === "phone" });
  if (!detail) notFound();
  const tenant = await getTenantInfo(db(), session.tenantId);
  const tz = tenant?.timeZone ?? "UTC";
  const { call, turns, bookings, sms, recording, revealedPhone } = detail;
  const outcome = outcomeDisplay(call.outcome, call.status);

  return (
    <main className="mx-auto flex max-w-4xl flex-col gap-8 px-4 py-10">
      <div className="flex flex-col gap-3">
        <Link href="/calls" className="text-sm text-zinc-500 hover:underline">
          All calls
        </Link>
        <PageTitle
          title={`Call ${formatDateTime(call.startedAt, tz)}`}
          subtitle={`${call.channel} · ${formatDuration(call.durationMs)} · ${call.turnCount} turns`}
        />
        <div className="flex flex-wrap items-center gap-3 text-sm">
          <Badge tone={outcome.tone}>{outcome.label}</Badge>
          {call.callerLastFour && (
            <span className="tabular-nums text-zinc-600 dark:text-zinc-400">
              Caller {revealedPhone ?? `•••• ${call.callerLastFour}`}
              {owner && !revealedPhone && (
                <Link href={`/calls/${call.id}?reveal=phone`} className="ml-2 underline">
                  Show full number
                </Link>
              )}
            </span>
          )}
          {call.outcome === "voicemail" && (
            <span className="text-zinc-600 dark:text-zinc-400">
              Voicemail: {voicemailReasonText(call.voicemailReason)}. The message is the last caller
              turn and the recording.
            </span>
          )}
          {call.outcome === "transferred" && call.transferToLast4 && (
            <span className="text-zinc-600 dark:text-zinc-400">
              Transferred to the number ending {call.transferToLast4}
            </span>
          )}
          {owner && (
            <Link
              href={`/calls/${call.id}/delete`}
              className="ml-auto text-red-700 underline dark:text-red-400"
            >
              Delete call
            </Link>
          )}
        </div>
      </div>

      {recording && (
        <section className="flex flex-col gap-3">
          <h2 className="text-sm font-medium text-zinc-500">Recording</h2>
          {/* The transcript below provides the text alternative for the call. */}
          {/* biome-ignore lint/a11y/useMediaCaption: this is an audio recording with a transcript below */}
          <audio
            className="w-full"
            controls
            preload="metadata"
            aria-label="Call recording"
            src={`/api/recordings/${call.id}`}
          />
        </section>
      )}

      <section className="flex flex-col gap-3">
        <h2 className="text-sm font-medium text-zinc-500">Transcript</h2>
        {turns.length === 0 ? (
          <Empty>The caller did not finish a turn.</Empty>
        ) : (
          <ol className="flex flex-col gap-3">
            {turns.map((t) => {
              const note = endReasonNote(t.endReason, t.bargeInSource);
              return (
                <li
                  key={t.idx}
                  className={t.role === "caller" ? "self-end text-right" : "self-start"}
                >
                  <div className="text-xs text-zinc-500">
                    {t.role === "caller" ? "Caller" : "Agent"}
                    {t.role === "agent" && (
                      <span className="ml-2 tabular-nums">
                        latency {formatMs(t.turnLatencyMs)}
                        {t.toolMs !== null && ` · tools ${formatMs(t.toolMs)}`}
                        {t.bargeInLatencyMs !== null &&
                          ` · barge-in ${formatMs(t.bargeInLatencyMs)}`}
                        {t.fillerSpoken && " · filler spoken"}
                      </span>
                    )}
                  </div>
                  <p
                    className={`mt-0.5 max-w-prose rounded-2xl px-3.5 py-2 ${
                      t.role === "caller"
                        ? "bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900"
                        : "bg-white ring-1 ring-zinc-200 dark:bg-zinc-900 dark:ring-zinc-800"
                    }`}
                  >
                    {t.text || <span className="text-zinc-400">(nothing said)</span>}
                  </p>
                  {note && (
                    <div className="mt-1">
                      <Badge tone="warn">{note}</Badge>
                    </div>
                  )}
                </li>
              );
            })}
          </ol>
        )}
      </section>

      <section className="flex flex-col gap-3">
        <h2 className="text-sm font-medium text-zinc-500">Bookings from this call</h2>
        {bookings.length === 0 ? (
          <Empty>No booking was made.</Empty>
        ) : (
          <ul className="flex flex-col gap-2">
            {bookings.map((b) => (
              <li
                key={b.id}
                className="rounded-xl border border-zinc-200 bg-white p-4 text-sm dark:border-zinc-800 dark:bg-zinc-900"
              >
                <div className="font-medium">
                  {b.service}, {formatDateTime(b.startAt, tz)} to {formatTime(b.endAt, tz)}
                </div>
                <div className="text-zinc-500">
                  {b.customerName} · {b.customerPhone} ·{" "}
                  <Badge tone={b.status === "confirmed" ? "good" : "neutral"}>{b.status}</Badge>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="flex flex-col gap-3">
        <h2 className="text-sm font-medium text-zinc-500">Text messages</h2>
        {sms.length === 0 ? (
          <Empty>No text was sent.</Empty>
        ) : (
          <ul className="flex flex-col gap-2">
            {sms.map((m) => (
              <li
                key={m.id}
                className="rounded-xl border border-zinc-200 bg-white p-4 text-sm dark:border-zinc-800 dark:bg-zinc-900"
              >
                <div className="flex flex-wrap items-center gap-2 text-zinc-500">
                  To {m.toPhone} · {formatDateTime(m.createdAt, tz)} ·
                  <Badge tone={m.status === "sent" ? "good" : "bad"}>{m.status}</Badge>
                  <Badge>{m.provider === "fake" ? "fake (not actually sent)" : m.provider}</Badge>
                </div>
                <p className="mt-1">{m.body}</p>
              </li>
            ))}
          </ul>
        )}
      </section>
    </main>
  );
}
