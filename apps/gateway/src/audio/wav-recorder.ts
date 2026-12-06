import { MULAW_SAMPLE_RATE } from "@parley/shared";
import { decodeMulawSample } from "./mulaw";

const SAMPLES_PER_MS = MULAW_SAMPLE_RATE / 1000;
const BYTES_PER_FRAME = 4; // two 16-bit samples
const HEADER_BYTES = 44;

/** Place each direction on the gateway clock and fill gaps with PCM silence. */
export class WavRecorder {
  private pcm = Buffer.alloc(0);
  private readonly cursor = { caller: 0, agent: 0 };
  private readonly maxFrames: number;

  constructor(
    private readonly startedAt: number,
    maxMs: number,
  ) {
    this.maxFrames = Math.floor(maxMs * SAMPLES_PER_MS);
  }

  append(track: "caller" | "agent", mulaw: Uint8Array, at: number): void {
    // Twilio plays queued agent frames in order, even when TTS sends them in a burst.
    const first = Math.max(this.frameAt(at), this.cursor[track]);
    const end = Math.min(this.maxFrames, first + mulaw.length);
    this.reserve(end);
    const side = track === "caller" ? 0 : 2;
    for (let i = first; i < end; i++) {
      this.pcm.writeInt16LE(
        decodeMulawSample(mulaw[i - first] ?? 0xff),
        i * BYTES_PER_FRAME + side,
      );
    }
    this.cursor[track] = end;
  }

  clearAgent(at: number): void {
    const first = this.frameAt(at);
    for (let i = first; i < this.cursor.agent; i++) {
      this.pcm.writeInt16LE(0, i * BYTES_PER_FRAME + 2);
    }
    this.cursor.agent = Math.min(first, this.cursor.agent);
  }

  finish(at: number): { wav: Buffer; durationMs: number } {
    const frames = this.frameAt(at);
    this.reserve(frames);
    const pcmBytes = frames * BYTES_PER_FRAME;
    const header = Buffer.alloc(HEADER_BYTES);
    header.write("RIFF", 0);
    header.writeUInt32LE(36 + pcmBytes, 4);
    header.write("WAVEfmt ", 8);
    header.writeUInt32LE(16, 16); // PCM format chunk length
    header.writeUInt16LE(1, 20); // linear PCM
    header.writeUInt16LE(2, 22); // stereo
    header.writeUInt32LE(MULAW_SAMPLE_RATE, 24);
    header.writeUInt32LE(MULAW_SAMPLE_RATE * BYTES_PER_FRAME, 28);
    header.writeUInt16LE(BYTES_PER_FRAME, 32);
    header.writeUInt16LE(16, 34);
    header.write("data", 36);
    header.writeUInt32LE(pcmBytes, 40);
    return {
      wav: Buffer.concat([header, this.pcm.subarray(0, pcmBytes)]),
      durationMs: Math.round(frames / SAMPLES_PER_MS),
    };
  }

  private frameAt(at: number): number {
    return Math.min(
      this.maxFrames,
      Math.max(0, Math.floor((at - this.startedAt) * SAMPLES_PER_MS)),
    );
  }

  private reserve(frames: number): void {
    const needed = frames * BYTES_PER_FRAME;
    if (needed <= this.pcm.length) return;
    const next = Buffer.alloc(
      Math.min(this.maxFrames * BYTES_PER_FRAME, Math.max(needed, this.pcm.length * 2, 8192)),
    );
    this.pcm.copy(next);
    this.pcm = next;
  }
}
