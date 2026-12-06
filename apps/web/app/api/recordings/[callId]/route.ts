import { DEMO_TENANT_ID } from "@parley/db/constants";
import { getRecording } from "@parley/db/dashboard";
import {
  createRecordingStore,
  type RecordingStorage,
  type RecordingStore,
} from "@parley/gateway/recordings";
import { db } from "../../../../lib/db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const stores = new Map<RecordingStorage, RecordingStore>();

export async function GET(req: Request, { params }: { params: Promise<{ callId: string }> }) {
  const { callId } = await params;
  const recording = await getRecording(db(), DEMO_TENANT_ID, callId);
  const headers = new Headers({ "Cache-Control": "private, no-store" });
  if (!recording) return new Response(null, { status: 404, headers });

  let wav: Uint8Array | null;
  try {
    let store = stores.get(recording.storage);
    if (!store) {
      store = createRecordingStore(recording.storage, process.cwd(), process.env);
      stores.set(recording.storage, store);
    }
    wav = await store.read(recording.storageKey);
  } catch {
    return new Response(null, { status: 503, headers });
  }
  if (!wav) return new Response(null, { status: 404, headers });

  headers.set("Content-Type", "audio/wav");
  headers.set("Accept-Ranges", "bytes");
  const range = req.headers.get("range");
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
