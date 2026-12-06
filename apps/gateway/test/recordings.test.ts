import { expect, it } from "vitest";
import { decodeMulaw, encodeMulaw } from "../src/audio/mulaw";
import { WavRecorder } from "../src/audio/wav-recorder";
import { loadConfig } from "../src/config";

it("matches G.711 vectors and round-trips signed PCM within quantization error", () => {
  const pcm = Int16Array.of(0, 32124, -32124, 988, -988);
  const mulaw = Uint8Array.of(0xff, 0x80, 0x00, 0xce, 0x4e);
  expect(decodeMulaw(mulaw)).toEqual(pcm);
  expect(encodeMulaw(pcm)).toEqual(mulaw);
  const candidate = Int16Array.of(-20000, -123, 0, 123, 20000, 32767);
  const decoded = decodeMulaw(encodeMulaw(candidate));
  for (const [i, sample] of candidate.entries()) {
    expect(Math.abs(sample - (decoded[i] ?? 0))).toBeLessThan(650);
  }
});

it("writes a stereo 8 kHz WAV with silence, ordered burst audio and a cleared tail", () => {
  const rec = new WavRecorder(1000, 100);
  rec.append("caller", Uint8Array.of(0xce, 0x4e), 1001);
  rec.append("agent", Uint8Array.of(0x80, 0x00), 1002);
  rec.append("agent", Uint8Array.of(0xce, 0x4e), 1002);
  rec.append("agent", new Uint8Array(10).fill(0xce), 1003);
  rec.clearAgent(1004);
  const { wav, durationMs } = rec.finish(1006);

  expect(durationMs).toBe(6);
  expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
  expect(wav.readUInt32LE(4)).toBe(wav.length - 8);
  expect(wav.toString("ascii", 8, 16)).toBe("WAVEfmt ");
  expect(wav.readUInt16LE(20)).toBe(1);
  expect(wav.readUInt16LE(22)).toBe(2);
  expect(wav.readUInt32LE(24)).toBe(8000);
  expect(wav.readUInt16LE(34)).toBe(16);
  expect(wav.readUInt32LE(40)).toBe(6 * 8 * 4);

  const frame = (i: number) => [wav.readInt16LE(44 + i * 4), wav.readInt16LE(46 + i * 4)];
  expect(frame(0)).toEqual([0, 0]);
  expect(frame(8)).toEqual([988, 0]);
  expect(frame(9)).toEqual([-988, 0]);
  expect(frame(16)).toEqual([0, 32124]);
  expect(frame(18)).toEqual([0, 988]);
  expect(frame(31)).toEqual([0, 988]);
  expect(frame(32)).toEqual([0, 0]);
  expect(frame(47)).toEqual([0, 0]);
});

it("requires S3 variables only for S3 recordings", () => {
  const DATABASE_URL_APP = "postgres://fixture@localhost:5433/parley";
  expect(loadConfig({ DATABASE_URL_APP }).PARLEY_RECORDINGS).toBe("local");
  expect(() => loadConfig({ DATABASE_URL_APP, PARLEY_RECORDINGS: "s3" })).toThrow(
    /S3_ENDPOINT[\s\S]*S3_SECRET_ACCESS_KEY/,
  );
});
