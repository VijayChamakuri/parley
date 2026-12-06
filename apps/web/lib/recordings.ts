import {
  createRecordingStore,
  type RecordingStorage,
  type RecordingStore,
} from "@parley/recordings";

// next.config.ts resolves RECORDINGS_DIR to an absolute path under the repo root.
const stores = new Map<RecordingStorage, RecordingStore>();

/** The recording store for a storage kind, created once per process. */
export function recordingStore(storage: RecordingStorage): RecordingStore {
  let store = stores.get(storage);
  if (!store) {
    store = createRecordingStore(storage, process.cwd(), process.env);
    stores.set(storage, store);
  }
  return store;
}

export async function deleteRecordingFile(storage: RecordingStorage, key: string): Promise<void> {
  await recordingStore(storage).delete(key);
}
