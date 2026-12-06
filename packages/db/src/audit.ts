import { redactPii } from "@parley/shared";
import type { Sql } from "./client";
import { type TenantSql, withTenantSql } from "./tenant";

// Audit log (ADR 0010). The app role may only INSERT and SELECT audit_log, so
// rows cannot be rewritten. meta holds counts and codes, never PII: writeAudit
// refuses a meta value that redactPii would change.

export type AuditAction =
  | "login_success"
  | "login_failure"
  | "logout"
  | "call_view"
  | "recording_play"
  | "phone_reveal"
  | "call_delete"
  | "retention_purge"
  | "billing_change";

export type AuditMeta = Record<string, string | number | boolean | null>;

export interface AuditEntry {
  tenantId: string;
  userId: string | null;
  action: AuditAction;
  targetType: string;
  targetId?: string | null;
  meta?: AuditMeta;
}

export interface AuditRow {
  id: string;
  userId: string | null;
  userEmail: string | null;
  action: AuditAction;
  targetType: string;
  targetId: string | null;
  at: Date;
  meta: AuditMeta;
}

function assertNoPii(meta: AuditMeta): void {
  for (const [key, value] of Object.entries(meta)) {
    if (typeof value === "string" && redactPii(value) !== value) {
      throw new Error(`audit meta "${key}" looks like PII; store a count or code instead`);
    }
  }
}

/** Append one audit row inside a tenant transaction. */
export async function writeAudit(tx: TenantSql, entry: AuditEntry): Promise<void> {
  const meta = entry.meta ?? {};
  assertNoPii(meta);
  await tx`
    insert into audit_log (tenant_id, user_id, action, target_type, target_id, meta)
    values (${entry.tenantId}, ${entry.userId}, ${entry.action}, ${entry.targetType},
            ${entry.targetId ?? null}, ${tx.json(meta)})`;
}

/** Append one audit row in its own tenant transaction. */
export async function audit(sql: Sql, entry: AuditEntry): Promise<void> {
  await withTenantSql(sql, entry.tenantId, (tx) => writeAudit(tx, entry));
}

/** The tenant's most recent audit rows, newest first. */
export async function listAudit(sql: Sql, tenantId: string, limit = 200): Promise<AuditRow[]> {
  return withTenantSql(sql, tenantId, async (tx) => [
    ...(await tx<AuditRow[]>`
      select a.id, a.user_id as "userId", u.email as "userEmail", a.action,
             a.target_type as "targetType", a.target_id as "targetId", a.at, a.meta
      from audit_log a left join users u on u.id = a.user_id and u.tenant_id = a.tenant_id
      where a.tenant_id = ${tenantId}
      order by a.at desc, a.id
      limit ${limit}`),
  ]);
}
