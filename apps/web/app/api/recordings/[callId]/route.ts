import { audit } from "@parley/db/audit";
import { getRecording } from "@parley/db/dashboard";
import { respond, sessionFromRequest } from "../../../../lib/auth";
import { db } from "../../../../lib/db";
import { recordingStore } from "../../../../lib/recordings";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request, { params }: { params: Promise<{ callId: string }> }) {
  const session = await sessionFromRequest(req);
  if (!session) return respond.unauthorized();
  const { callId } = await params;
  const recording = await getRecording(db(), session.tenantId, callId);
  const headers = new Headers({ "Cache-Control": "private, no-store" });
  if (!recording) return new Response(null, { status: 404, headers });

  let wav: Uint8Array | null;
  try {
    wav = await recordingStore(recording.storage).read(recording.storageKey);
  } catch {
    return new Response(null, { status: 503, headers });
  }
  if (!wav) return new Response(null, { status: 404, headers });

  const range = req.headers.get("range");
  // The player fetches in ranges; audit one play per request from the start.
  if (range === null || /^bytes=0-/i.test(range)) {
    await audit(db(), {
      tenantId: session.tenantId,
      userId: session.userId,
      action: "recording_play",
      targetType: "call",
      targetId: callId,
    });
  }

  headers.set("Content-Type", "audio/wav");
  headers.set("Accept-Ranges", "bytes");
  if (range !== null) {
    const match = /^bytes=(\d*)-(\d*)$/i.exec(range);
    const start = match?.[1] ? Number(match[1]) : Math.max(0, wav.length - Number(match?.[2]));
    const end =
      match?.[1] && match[2] ? Math.min(wav.length - 1, Number(match[2])) : wav.length - 1;
    if (!match || start > end || !Number.isSafeInteger(start) || !Number.isSafeInteger(end)) {
      headers.set("Content-Range", `bytes */${wav.length}`);
      return new Response(null, { status: 416, headers });
    }
    headers.set("Content-Range", `bytes ${start}-${end}/${wav.length}`);
    headers.set("Content-Length", String(end - start + 1));
    return new Response(Uint8Array.from(wav.subarray(start, end + 1)), { status: 206, headers });
  }

  headers.set("Content-Length", String(wav.length));
  return new Response(Uint8Array.from(wav), { headers });
}
