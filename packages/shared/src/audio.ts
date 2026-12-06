import { AUDIO_CHANNELS, AUDIO_SAMPLE_RATE, type ErrorCode } from "./messages";

// Binary WebSocket frames, both directions:
//   byte 0      frame kind (0x01 = audio)
//   bytes 1..n  PCM s16le, mono, 16 kHz (the format declared in session.start)
// Only little-endian hosts are supported, which covers every browser and
// server Parley targets (x86-64, Apple Silicon, ARM64 Linux).

export const FRAME_KIND_AUDIO = 0x01;

export const BYTES_PER_SAMPLE = 2;

export type AudioFormat = "pcm16k" | "mulaw8k";
export const MULAW_SAMPLE_RATE = 8000;
export const MULAW_FRAME_BYTES = MULAW_SAMPLE_RATE / 50;
export const MULAW_SILENCE = 0xff;

export function audioSampleRate(format: AudioFormat): number {
  return format === "mulaw8k" ? MULAW_SAMPLE_RATE : AUDIO_SAMPLE_RATE;
}

export function audioDurationMs(format: AudioFormat, byteLength: number): number {
  return format === "mulaw8k" ? (byteLength * 1000) / MULAW_SAMPLE_RATE : pcmDurationMs(byteLength);
}

/** Largest PCM payload in one frame: 250 ms of 16 kHz mono s16le. */
export const MAX_AUDIO_PAYLOAD_BYTES = (AUDIO_SAMPLE_RATE * AUDIO_CHANNELS * BYTES_PER_SAMPLE) / 4;

/** Largest whole frame, header included. */
export const MAX_AUDIO_FRAME_BYTES = 1 + MAX_AUDIO_PAYLOAD_BYTES;

/** Samples the browser sends per frame: 20 ms. */
export const CLIENT_FRAME_SAMPLES = AUDIO_SAMPLE_RATE / 50;

/** Samples the gateway sends per agent audio frame: 40 ms. */
export const AGENT_FRAME_SAMPLES = AUDIO_SAMPLE_RATE / 25;

export function pcmDurationMs(byteLength: number): number {
  return (byteLength / BYTES_PER_SAMPLE / AUDIO_SAMPLE_RATE) * 1000;
}

/** Wrap PCM s16le bytes (or samples) in an audio frame. */
export function encodeAudioFrame(pcm: Uint8Array | Int16Array): Uint8Array {
  const bytes =
    pcm instanceof Int16Array ? new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength) : pcm;
  const frame = new Uint8Array(1 + bytes.byteLength);
  frame[0] = FRAME_KIND_AUDIO;
  frame.set(bytes, 1);
  return frame;
}

export type DecodedFrame =
  | { ok: true; kind: typeof FRAME_KIND_AUDIO; pcm: Uint8Array }
  | { ok: false; code: ErrorCode; error: string };

/** Validate and unwrap a binary frame. Never throws. The PCM is a view, not a copy. */
export function decodeAudioFrame(frame: Uint8Array): DecodedFrame {
  if (frame.byteLength > MAX_AUDIO_FRAME_BYTES) {
    return {
      ok: false,
      code: "frame_too_large",
      error: `Frame is ${frame.byteLength} bytes; the limit is ${MAX_AUDIO_FRAME_BYTES}.`,
    };
  }
  if (frame.byteLength === 0) {
    return { ok: false, code: "invalid_audio", error: "Empty frame." };
  }
  const kind = frame[0];
  if (kind !== FRAME_KIND_AUDIO) {
    return { ok: false, code: "unknown_frame_kind", error: `Unknown frame kind ${kind}.` };
  }
  const pcm = frame.subarray(1);
  if (pcm.byteLength === 0 || pcm.byteLength % BYTES_PER_SAMPLE !== 0) {
    return {
      ok: false,
      code: "invalid_audio",
      error: "Audio payload must be a non-empty whole number of 16-bit samples.",
    };
  }
  return { ok: true, kind: FRAME_KIND_AUDIO, pcm };
}

/** Copy PCM bytes into a fresh, aligned Int16Array. */
export function pcmBytesToInt16(pcm: Uint8Array): Int16Array {
  const copy = new Uint8Array(pcm.byteLength);
  copy.set(pcm);
  return new Int16Array(copy.buffer);
}
