import { resolve } from "node:path";
import { S3Client } from "@aws-sdk/client-s3";
import { z } from "zod";
import { LocalRecordingStore } from "./local";
import { S3RecordingStore } from "./s3";

export type RecordingStorage = "local" | "s3";
export interface RecordingStore {
  readonly storage: RecordingStorage;
  write(key: string, wav: Uint8Array): Promise<void>;
  read(key: string): Promise<Uint8Array | null>;
  /** Remove a recording; succeeds when it is already gone (retention, call delete). */
  delete(key: string): Promise<void>;
}

const s3Schema = z.object({
  S3_ENDPOINT: z.url({ protocol: /^https?$/ }),
  S3_BUCKET: z.string().min(1),
  S3_REGION: z.string().min(1),
  S3_ACCESS_KEY_ID: z.string().min(1),
  S3_SECRET_ACCESS_KEY: z.string().min(1),
});

export function recordingS3Config(env: unknown) {
  return s3Schema.safeParse(env);
}

export function createRecordingStore(
  storage: RecordingStorage,
  root: string,
  env: unknown,
): RecordingStore {
  if (storage === "local") {
    const { RECORDINGS_DIR } = z.object({ RECORDINGS_DIR: z.string().optional() }).parse(env);
    return new LocalRecordingStore(resolve(root, RECORDINGS_DIR || "./data/recordings"));
  }
  const result = recordingS3Config(env);
  if (!result.success) {
    throw new Error(
      `S3 recording configuration requires valid values for ${result.error.issues.map((i) => i.path.join(".")).join(", ")}`,
    );
  }
  const cfg = result.data;
  return new S3RecordingStore(
    new S3Client({
      endpoint: cfg.S3_ENDPOINT,
      region: cfg.S3_REGION,
      credentials: {
        accessKeyId: cfg.S3_ACCESS_KEY_ID,
        secretAccessKey: cfg.S3_SECRET_ACCESS_KEY,
      },
      forcePathStyle: true,
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
    }),
    cfg.S3_BUCKET,
  );
}
