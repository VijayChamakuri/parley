import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type DeleteObjectCommand,
  GetObjectCommand,
  type PutObjectCommand,
} from "@aws-sdk/client-s3";
import { expect, it, vi } from "vitest";
import { LocalRecordingStore, S3RecordingStore } from "../src";

it("stores a private local file and rejects paths outside the recording directory", async () => {
  const dir = await mkdtemp(join(tmpdir(), "parley-recordings-"));
  try {
    const store = new LocalRecordingStore(dir);
    const key = "00000000-0000-4000-8000-000000000002.wav";
    expect(await store.read(key)).toBeNull();
    await store.write(key, Uint8Array.of(1, 2));
    expect(Array.from((await store.read(key)) ?? [])).toEqual([1, 2]);
    await store.delete(key);
    expect(await store.read(key)).toBeNull();
    await expect(store.delete(key)).resolves.toBeUndefined();
    await expect(store.write("../outside.wav", Uint8Array.of(1))).rejects.toThrow(
      "Invalid local recording key",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("puts and gets an S3 object using the configured bucket", async () => {
  const send = vi.fn(async (command: GetObjectCommand | PutObjectCommand | DeleteObjectCommand) =>
    command instanceof GetObjectCommand
      ? { Body: { transformToByteArray: async () => Uint8Array.of(1, 2) } }
      : {},
  );
  const store = new S3RecordingStore({ send }, "fixture-bucket");
  await store.write("call.wav", Uint8Array.of(1, 2));
  expect(await store.read("call.wav")).toEqual(Uint8Array.of(1, 2));
  expect(send.mock.calls.slice(0, 2).map(([command]) => command.input)).toEqual([
    {
      Bucket: "fixture-bucket",
      Key: "call.wav",
      Body: Uint8Array.of(1, 2),
      ContentType: "audio/wav",
    },
    { Bucket: "fixture-bucket", Key: "call.wav" },
  ]);
  await store.delete("call.wav");
  expect(send.mock.calls.at(-1)?.[0].input).toEqual({ Bucket: "fixture-bucket", Key: "call.wav" });
  send.mockRejectedValueOnce(Object.assign(new Error("missing"), { name: "NoSuchKey" }));
  await expect(store.read("missing.wav")).resolves.toBeNull();
});
