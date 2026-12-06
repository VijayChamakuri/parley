import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { RecordingStore } from "./store";

export class LocalRecordingStore implements RecordingStore {
  readonly storage = "local";

  constructor(private readonly directory: string) {}

  async write(key: string, wav: Uint8Array): Promise<void> {
    const path = this.path(key);
    const temp = join(this.directory, `.${randomUUID()}.tmp`);
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    try {
      await writeFile(temp, wav, { mode: 0o600, flag: "wx" });
      await rename(temp, path);
    } finally {
      await rm(temp, { force: true });
    }
  }

  async read(key: string): Promise<Uint8Array | null> {
    try {
      return await readFile(this.path(key));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  async delete(key: string): Promise<void> {
    await rm(this.path(key), { force: true });
  }

  private path(key: string): string {
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.wav$/i.test(key)) {
      throw new Error("Invalid local recording key");
    }
    return join(this.directory, key);
  }
}
