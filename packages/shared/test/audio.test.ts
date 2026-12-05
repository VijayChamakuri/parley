import { describe, expect, it } from "vitest";
import {
  decodeAudioFrame,
  encodeAudioFrame,
  FRAME_KIND_AUDIO,
  MAX_AUDIO_FRAME_BYTES,
  MAX_AUDIO_PAYLOAD_BYTES,
  pcmBytesToInt16,
  pcmDurationMs,
} from "../src";

describe("audio frames", () => {
  it("round-trips Int16 samples", () => {
    const samples = Int16Array.from([0, 1, -1, 32767, -32768, 1234]);
    const frame = encodeAudioFrame(samples);
    expect(frame[0]).toBe(FRAME_KIND_AUDIO);
    expect(frame.byteLength).toBe(1 + samples.byteLength);

    const decoded = decodeAudioFrame(frame);
    if (!decoded.ok) throw new Error(decoded.error);
    expect(Array.from(pcmBytesToInt16(decoded.pcm))).toEqual(Array.from(samples));
  });

  it("round-trips raw bytes and keeps little-endian order", () => {
    const frame = encodeAudioFrame(Int16Array.from([0x0201]));
    expect(Array.from(frame)).toEqual([FRAME_KIND_AUDIO, 0x01, 0x02]);
  });

  it("accepts the largest allowed frame", () => {
    const frame = encodeAudioFrame(new Uint8Array(MAX_AUDIO_PAYLOAD_BYTES));
    expect(frame.byteLength).toBe(MAX_AUDIO_FRAME_BYTES);
    expect(decodeAudioFrame(frame).ok).toBe(true);
  });

  it.each([
    [
      "oversize",
      new Uint8Array(MAX_AUDIO_FRAME_BYTES + 2).fill(FRAME_KIND_AUDIO),
      "frame_too_large",
    ],
    ["empty", new Uint8Array(0), "invalid_audio"],
    ["header only", Uint8Array.from([FRAME_KIND_AUDIO]), "invalid_audio"],
    ["odd payload", Uint8Array.from([FRAME_KIND_AUDIO, 1, 2, 3]), "invalid_audio"],
    ["unknown kind", Uint8Array.from([0x02, 0, 0]), "unknown_frame_kind"],
  ])("rejects %s frames", (_label, frame, code) => {
    expect(decodeAudioFrame(frame)).toMatchObject({ ok: false, code });
  });

  it("computes PCM duration", () => {
    expect(pcmDurationMs(640)).toBe(20);
  });
});
