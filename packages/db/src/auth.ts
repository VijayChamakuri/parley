import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { writeAudit } from "./audit";
import type { Sql } from "./client";
import { isUuid, withTenantSql } from "./tenant";

// Dashboard auth (ADR 0010): scrypt password hashes and server-side sessions.
// The cookie carries the tenant id and a random token; the database stores only
// the token's SHA-256, so a leaked sessions table cannot be replayed.

const scryptAsync = promisify(scrypt) as (
  password: string,
  salt: Buffer,
  keylen: number,
  options: { N: number; r: number; p: number; maxmem: number },
) => Promise<Buffer>;

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64, saltBytes: 16 } as const;
const MAXMEM = 64 * 1024 * 1024;

export const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
export const LOGIN_WINDOW_MS = 15 * 60 * 1000;
export const LOGIN_MAX_FAILURES = 5;
export const MIN_PASSWORD_LENGTH = 12;

export type UserRole = "owner" | "staff";

/** scrypt$N$r$p$salt$hash, base64url parts. */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SCRYPT.saltBytes);
  const { N, r, p, keylen } = SCRYPT;
  const hash = await scryptAsync(password, salt, keylen, { N, r, p, maxmem: MAXMEM });
  return ["scrypt", N, r, p, salt.toString("base64url"), hash.toString("base64url")].join("$");
}

/** Constant-time check of a password against a stored hash; false for any malformed hash. */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const [N, r, p] = parts.slice(1, 4).map(Number);
  const salt = Buffer.from(parts[4] ?? "", "base64url");
  const expected = Buffer.from(parts[5] ?? "", "base64url");
  if (!N || !r || !p || salt.length === 0 || expected.length === 0) return false;
  const actual = await scryptAsync(password, salt, expected.length, { N, r, p, maxmem: MAXMEM });
  return timingSafeEqual(actual, expected);
}

/** Hash used for an unknown email, so a miss costs the same time as a wrong password. */
let decoyHash: Promise<string> | undefined;

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function emailHash(email: string): string {
  return sha256(`parley-login:${normalizeEmail(email)}`);
}

export interface NewUser {
  tenantId: string;
  email: string;
  password: string;
  role: UserRole;
}

/** Create a dashboard user (owner-role connection: pnpm user:create and the seed). */
export async function createUser(sql: Sql, user: NewUser): Promise<string> {
  const email = normalizeEmail(user.email);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error("email is not valid");
  if (user.password.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`password must be at least ${MIN_PASSWORD_LENGTH} characters`);
  }
  const passwordHash = await hashPassword(user.password);
  return withTenantSql(sql, user.tenantId, async (tx) => {
    const [tenant] = await tx`select id from tenants where id = ${user.tenantId}`;
    if (!tenant) throw new Error("tenant not found");
    const [row] = await tx<{ id: string }[]>`
      insert into users (tenant_id, email, password_hash, role)
      values (${user.tenantId}, ${email}, ${passwordHash}, ${user.role})
      returning id`;
    if (!row) throw new Error("insert into users returned no row");
    return row.id;
  });
}

export interface SessionUser {
  sessionId: string;
  userId: string;
  tenantId: string;
  email: string;
  role: UserRole;
  expiresAt: Date;
}

export type LoginResult =
  | { ok: true; cookie: string; expiresAt: Date; user: SessionUser }
  | { ok: false; reason: "invalid" | "rate_limited" };

/**
 * Check an email and password. At most LOGIN_MAX_FAILURES failures per email
 * per LOGIN_WINDOW_MS; past that, the password is not even checked. Success
 * and failure for a known user write audit rows; an unknown email has no
 * tenant to audit under and is only counted.
 */
export async function login(
  sql: Sql,
  email: string,
  password: string,
  now = new Date(),
): Promise<LoginResult> {
  const key = emailHash(email);
  const since = new Date(now.getTime() - LOGIN_WINDOW_MS);
  decoyHash ??= hashPassword(randomBytes(16).toString("hex"));
  const decoy = await decoyHash;
  // One transaction per attempt, serialized per email by an advisory lock
  // (M6): count, check and record happen as one step, so parallel wrong
  // guesses cannot slip past LOGIN_MAX_FAILURES.
  const attempt = await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
    await tx`delete from login_failures where email_hash = ${key} and at < ${since}`;
    const [{ failures } = { failures: 0 }] = await tx<{ failures: number }[]>`
      select count(*)::int as failures from login_failures
      where email_hash = ${key} and at >= ${since}`;
    const [user] = await tx<
      { id: string; tenant_id: string; password_hash: string; role: UserRole }[]
    >`select id, tenant_id, password_hash, role from parley_login_lookup(${normalizeEmail(email)})`;
    if (failures >= LOGIN_MAX_FAILURES) return { user, outcome: "rate_limited" as const };
    const valid = await verifyPassword(password, user?.password_hash ?? decoy);
    if (!user || !valid) {
      await tx`insert into login_failures (email_hash, at) values (${key}, ${now})`;
      return { user, outcome: "invalid" as const };
    }
    await tx`delete from login_failures where email_hash = ${key}`;
    return { user, outcome: "ok" as const };
  });
  const user = attempt.user;
  if (attempt.outcome === "rate_limited") {
    if (user) await failureAudit(sql, user.tenant_id, user.id, "rate_limited");
    return { ok: false, reason: "rate_limited" };
  }
  if (attempt.outcome === "invalid" || !user) {
    if (user) await failureAudit(sql, user.tenant_id, user.id, "bad_password");
    return { ok: false, reason: "invalid" };
  }

  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(now.getTime() + SESSION_TTL_MS);
  const sessionId = await withTenantSql(sql, user.tenant_id, async (tx) => {
    const [row] = await tx<{ id: string }[]>`
      insert into sessions (user_id, tenant_id, token_hash, expires_at, created_at)
      values (${user.id}, ${user.tenant_id}, ${sha256(token)}, ${expiresAt}, ${now})
      returning id`;
    await writeAudit(tx, {
      tenantId: user.tenant_id,
      userId: user.id,
      action: "login_success",
      targetType: "user",
      targetId: user.id,
    });
    return row?.id ?? "";
  });
  return {
    ok: true,
    cookie: `${user.tenant_id}.${token}`,
    expiresAt,
    user: {
      sessionId,
      userId: user.id,
      tenantId: user.tenant_id,
      email: normalizeEmail(email),
      role: user.role,
      expiresAt,
    },
  };
}

async function failureAudit(sql: Sql, tenantId: string, userId: string, reason: string) {
  await withTenantSql(sql, tenantId, (tx) =>
    writeAudit(tx, {
      tenantId,
      userId,
      action: "login_failure",
      targetType: "user",
      targetId: userId,
      meta: { reason },
    }),
  );
}

function parseCookie(cookie: string | undefined): { tenantId: string; token: string } | null {
  if (!cookie) return null;
  const match = /^([0-9a-f-]{36})\.([\w-]{43})$/i.exec(cookie);
  if (!match?.[1] || !match[2] || !isUuid(match[1])) return null;
  return { tenantId: match[1], token: match[2] };
}

/** The live session a cookie names, or null (unknown, expired or malformed). */
export async function resolveSession(
  sql: Sql,
  cookie: string | undefined,
  now = new Date(),
): Promise<SessionUser | null> {
  const parsed = parseCookie(cookie);
  if (!parsed) return null;
  return withTenantSql(sql, parsed.tenantId, async (tx) => {
    const [row] = await tx<SessionUser[]>`
      select s.id as "sessionId", u.id as "userId", s.tenant_id as "tenantId", u.email,
             u.role, s.expires_at as "expiresAt"
      from sessions s join users u on u.id = s.user_id and u.tenant_id = s.tenant_id
      where s.tenant_id = ${parsed.tenantId} and s.token_hash = ${sha256(parsed.token)}
        and s.expires_at > ${now}`;
    return row ?? null;
  });
}

/** End a session (logout). Returns whether one was found. */
export async function endSession(sql: Sql, cookie: string | undefined): Promise<boolean> {
  const parsed = parseCookie(cookie);
  if (!parsed) return false;
  return withTenantSql(sql, parsed.tenantId, async (tx) => {
    const [row] = await tx<{ user_id: string }[]>`
      delete from sessions
      where tenant_id = ${parsed.tenantId} and token_hash = ${sha256(parsed.token)}
      returning user_id`;
    if (!row) return false;
    await writeAudit(tx, {
      tenantId: parsed.tenantId,
      userId: row.user_id,
      action: "logout",
      targetType: "user",
      targetId: row.user_id,
    });
    return true;
  });
}
