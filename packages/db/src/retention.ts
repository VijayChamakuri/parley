import { writeAudit } from "./audit";
import type { Sql } from "./client";
import { type TenantSql, withTenantSql } from "./tenant";

// Retention and deletion (ADR 0010, docs/retention.md).
//
// Deleting a call removes its turns, its recording row and file, and the
// texts sent for its bookings. Its bookings stay (the appointment still
// happens) but lose the link to the call. Retention also deletes bookings
// that ended before the cutoff, with their texts.

export type RecordingStorage = "local" | "s3";

/** Deletes a recording file. Must succeed when the file is already gone. */
export type DeleteRecordingFile = (storage: RecordingStorage, key: string) => Promise<void>;

export interface DeletedCounts {
  calls: number;
  turns: number;
  recordings: number;
  sms: number;
  bookingsUnlinked: number;
}

interface Deleted extends DeletedCounts {
  files: { storage: RecordingStorage; key: string }[];
}

async function deleteCallsTx(tx: TenantSql, tenantId: string, callIds: string[]): Promise<Deleted> {
  if (callIds.length === 0) {
    return { calls: 0, turns: 0, recordings: 0, sms: 0, bookingsUnlinked: 0, files: [] };
  }
  const files = await tx<{ storage: RecordingStorage; key: string }[]>`
    delete from recordings where tenant_id = ${tenantId} and call_id = any(${callIds}::uuid[])
    returning storage, storage_key as key`;
  const turns = await tx`
    delete from turns where tenant_id = ${tenantId} and call_id = any(${callIds}::uuid[])`;
  const sms = await tx`
    delete from sms_messages s using bookings b
    where s.tenant_id = ${tenantId} and b.tenant_id = s.tenant_id and b.id = s.booking_id
      and b.call_id = any(${callIds}::uuid[])`;
  const unlinked = await tx`
    update bookings set call_id = null
    where tenant_id = ${tenantId} and call_id = any(${callIds}::uuid[])`;
  const calls = await tx`
    delete from calls where tenant_id = ${tenantId} and id = any(${callIds}::uuid[])`;
  return {
    calls: calls.count,
    turns: turns.count,
    recordings: files.length,
    sms: sms.count,
    bookingsUnlinked: unlinked.count,
    files: [...files],
  };
}

/** Delete recording files after the rows are gone; returns how many failed. */
async function deleteFiles(files: Deleted["files"], deleteFile: DeleteRecordingFile) {
  let failed = 0;
  for (const f of files) {
    try {
      await deleteFile(f.storage, f.key);
    } catch {
      failed += 1;
    }
  }
  return failed;
}

/**
 * Delete one call for an owner, with its recording file, and audit it.
 * Returns null when the call is not this tenant's.
 */
export async function deleteCall(
  sql: Sql,
  tenantId: string,
  userId: string,
  callId: string,
  deleteFile: DeleteRecordingFile,
): Promise<(DeletedCounts & { filesFailed: number }) | null> {
  const deleted = await withTenantSql(sql, tenantId, async (tx) => {
    const [call] = await tx`select id from calls where tenant_id = ${tenantId} and id = ${callId}`;
    if (!call) return null;
    const result = await deleteCallsTx(tx, tenantId, [callId]);
    await writeAudit(tx, {
      tenantId,
      userId,
      action: "call_delete",
      targetType: "call",
      targetId: callId,
      meta: { turns: result.turns, recordings: result.recordings, sms: result.sms },
    });
    return result;
  });
  if (!deleted) return null;
  const { files, ...counts } = deleted;
  return { ...counts, filesFailed: await deleteFiles(files, deleteFile) };
}

export interface TenantPurge extends DeletedCounts {
  tenantId: string;
  retentionDays: number;
  cutoff: Date;
  oldBookings: number;
  filesFailed: number;
}

/**
 * Purge one tenant's data older than its retention_days. A dry run counts
 * what would go and changes nothing (no rows, no files, no audit row).
 */
export async function purgeTenant(
  sql: Sql,
  tenantId: string,
  options: { now: Date; dryRun: boolean; deleteFile: DeleteRecordingFile },
): Promise<TenantPurge> {
  const result = await withTenantSql(sql, tenantId, async (tx) => {
    const [tenant] = await tx<{ retention_days: number }[]>`
      select retention_days from tenants where id = ${tenantId}`;
    if (!tenant) throw new Error("tenant not found");
    const cutoff = new Date(options.now.getTime() - tenant.retention_days * 86_400_000);
    const old = await tx<{ id: string }[]>`
      select id from calls where tenant_id = ${tenantId} and started_at < ${cutoff}`;
    const callIds = old.map((r) => r.id);

    if (options.dryRun) {
      const [counts] = await tx<
        { turns: number; recordings: number; sms: number; linked: number; old_bookings: number }[]
      >`
        select
          (select count(*)::int from turns where tenant_id = ${tenantId} and call_id = any(${callIds}::uuid[])) as turns,
          (select count(*)::int from recordings where tenant_id = ${tenantId} and call_id = any(${callIds}::uuid[])) as recordings,
          (select count(*)::int from sms_messages s join bookings b on b.id = s.booking_id and b.tenant_id = s.tenant_id
             where s.tenant_id = ${tenantId} and (b.call_id = any(${callIds}::uuid[]) or b.end_at < ${cutoff})) as sms,
          (select count(*)::int from bookings where tenant_id = ${tenantId} and call_id = any(${callIds}::uuid[])) as linked,
          (select count(*)::int from bookings where tenant_id = ${tenantId} and end_at < ${cutoff}) as old_bookings`;
      return {
        cutoff,
        retentionDays: tenant.retention_days,
        calls: callIds.length,
        turns: counts?.turns ?? 0,
        recordings: counts?.recordings ?? 0,
        sms: counts?.sms ?? 0,
        bookingsUnlinked: counts?.linked ?? 0,
        oldBookings: counts?.old_bookings ?? 0,
        files: [] as Deleted["files"],
      };
    }

    const deleted = await deleteCallsTx(tx, tenantId, callIds);
    const oldSms = await tx`
      delete from sms_messages s using bookings b
      where s.tenant_id = ${tenantId} and b.tenant_id = s.tenant_id and b.id = s.booking_id
        and b.end_at < ${cutoff}`;
    const oldBookings = await tx`
      delete from bookings where tenant_id = ${tenantId} and end_at < ${cutoff}`;
    const counts = {
      calls: deleted.calls,
      turns: deleted.turns,
      recordings: deleted.recordings,
      sms: deleted.sms + oldSms.count,
      bookingsUnlinked: deleted.bookingsUnlinked,
      oldBookings: oldBookings.count,
    };
    await writeAudit(tx, {
      tenantId,
      userId: null,
      action: "retention_purge",
      targetType: "tenant",
      targetId: tenantId,
      meta: { ...counts, retentionDays: tenant.retention_days },
    });
    return { cutoff, retentionDays: tenant.retention_days, ...counts, files: deleted.files };
  });
  const { files, ...rest } = result;
  const filesFailed = options.dryRun ? 0 : await deleteFiles(files, options.deleteFile);
  return { tenantId, ...rest, filesFailed };
}

/**
 * Purge every tenant. Tenants are listed with parley_tenant_ids() (a
 * SECURITY DEFINER function, migration 0009), so this works for the owner
 * role and for the app role; each purge runs under that tenant's RLS.
 */
export async function runRetention(
  sql: Sql,
  options: { now?: Date; dryRun: boolean; deleteFile: DeleteRecordingFile },
): Promise<TenantPurge[]> {
  const now = options.now ?? new Date();
  const tenants = await sql<{ id: string }[]>`select parley_tenant_ids() as id`;
  const results: TenantPurge[] = [];
  for (const t of tenants) {
    results.push(await purgeTenant(sql, t.id, { ...options, now }));
  }
  return results;
}

/** Advisory lock key for retention runs ("parley retention"). */
export const RETENTION_LOCK_KEY = 7_065_726_101;

/**
 * Run retention unless another process is already running it (M6): a
 * session-level Postgres advisory lock on one reserved connection. Returns
 * null when the lock is held elsewhere.
 */
export async function runRetentionLocked(
  sql: Sql,
  options: { now?: Date; dryRun: boolean; deleteFile: DeleteRecordingFile },
): Promise<TenantPurge[] | null> {
  const conn = await sql.reserve();
  try {
    const [row] = await conn<{ locked: boolean }[]>`
      select pg_try_advisory_lock(${RETENTION_LOCK_KEY}) as locked`;
    if (!row?.locked) return null;
    try {
      return await runRetention(sql, options);
    } finally {
      await conn`select pg_advisory_unlock(${RETENTION_LOCK_KEY})`;
    }
  } finally {
    conn.release();
  }
}
