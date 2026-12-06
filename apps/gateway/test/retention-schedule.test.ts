import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEMO_TENANT_ID, RETENTION_LOCK_KEY } from "@parley/db";
import { createAppTestDatabase } from "@parley/db/testing";
import { LocalRecordingStore } from "@parley/recordings";
import type { FastifyBaseLogger } from "fastify";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { RetentionSchedule } from "../src/retention-schedule";
import { waitFor } from "./voice-helpers";

// RETENTION_SCHEDULE (M6): the gateway's daily purge, as the app role, guarded
// by an advisory lock so two processes never run it together.

let db: Awaited<ReturnType<typeof createAppTestDatabase>>;
let dir: string;
let store: LocalRecordingStore;
const log = () =>
  ({
    info: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
  }) as unknown as FastifyBaseLogger & Record<"info" | "warn", ReturnType<typeof vi.fn>>;

beforeAll(async () => {
  db = await createAppTestDatabase();
  dir = await mkdtemp(join(tmpdir(), "parley-schedule-"));
  store = new LocalRecordingStore(dir);
});
afterAll(async () => {
  await db?.drop();
  if (dir) await rm(dir, { recursive: true, force: true });
});

it("purges old calls and their recording files as the app role", async () => {
  const [c] = await db.owner<{ id: string }[]>`
    insert into calls (tenant_id, channel, started_at) values (${DEMO_TENANT_ID}, 'phone', now() - interval '40 days')
    returning id`;
  const call = c?.id ?? "";
  await store.write(`${call}.wav`, Uint8Array.of(1, 2));
  await db.owner`insert into recordings (tenant_id, call_id, storage, storage_key, format, duration_ms, bytes)
                 values (${DEMO_TENANT_ID}, ${call}, 'local', ${`${call}.wav`}, 'wav', 1, 2)`;
  const schedule = new RetentionSchedule(db.app, store, log());
  expect(await schedule.runOnce()).toBe("ran");
  expect(await db.owner`select 1 from calls where id = ${call}`).toHaveLength(0);
  expect(await store.read(`${call}.wav`)).toBeNull();
});

it("skips the run while another process holds the lock", async () => {
  const holder = await db.owner.reserve();
  try {
    await holder`select pg_advisory_lock(${RETENTION_LOCK_KEY})`;
    const l = log();
    expect(await new RetentionSchedule(db.app, store, l).runOnce()).toBe("skipped");
    expect(l.info).toHaveBeenCalledWith("retention skipped: another process holds the lock");
  } finally {
    await holder`select pg_advisory_unlock(${RETENTION_LOCK_KEY})`;
    holder.release();
  }
});

it("runs on its timer until stopped", async () => {
  const l = log();
  const schedule = new RetentionSchedule(db.app, store, l, 30, 10);
  schedule.start();
  await waitFor(() => l.info.mock.calls.filter(([, msg]) => msg === "retention run").length >= 2, {
    timeoutMs: 5000,
  });
  await schedule.stop();
  const runs = l.info.mock.calls.length;
  await new Promise((r) => setTimeout(r, 100));
  expect(l.info.mock.calls.length).toBe(runs);
});
