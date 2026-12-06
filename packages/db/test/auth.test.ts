import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { audit, listAudit } from "../src/audit";
import {
  createUser,
  emailHash,
  endSession,
  hashPassword,
  LOGIN_MAX_FAILURES,
  login,
  resolveSession,
  SESSION_TTL_MS,
  verifyPassword,
} from "../src/auth";
import type { Sql } from "../src/client";
import { DEMO_TENANT_ID } from "../src/constants";
import { DEMO_OWNER_EMAIL, seedDemoOwner } from "../src/seed";
import { createAppTestDatabase } from "../src/testing";

const PASSWORD = "correct horse battery";

describe("password hashing (scrypt)", () => {
  it("verifies the right password and rejects others, with a fresh salt each time", async () => {
    const a = await hashPassword(PASSWORD);
    const b = await hashPassword(PASSWORD);
    expect(a).toMatch(/^scrypt\$16384\$8\$1\$[\w-]+\$[\w-]+$/);
    expect(a).not.toBe(b);
    expect(a).not.toContain(PASSWORD);
    expect(await verifyPassword(PASSWORD, a)).toBe(true);
    expect(await verifyPassword("wrong password!", a)).toBe(false);
    expect(await verifyPassword(PASSWORD, "not-a-hash")).toBe(false);
  });
});

describe("login, sessions and logout (as parley_app)", () => {
  let owner: Sql;
  let app: Sql;
  let url: string;
  let drop: () => Promise<void>;
  let otherTenant: string;

  beforeAll(async () => {
    ({ owner, app, url, drop } = await createAppTestDatabase());
    const [t] = await owner<
      { id: string }[]
    >`insert into tenants (name) values ('Other') returning id`;
    otherTenant = t?.id ?? "";
    await createUser(owner, {
      tenantId: DEMO_TENANT_ID,
      email: "Owner@Example.com",
      password: PASSWORD,
      role: "owner",
    });
    await createUser(owner, {
      tenantId: otherTenant,
      email: "staff@other.test",
      password: PASSWORD,
      role: "staff",
    });
  });
  afterAll(async () => drop?.());

  it("stores the email lowercased and only a password hash", async () => {
    const [row] = await owner<{ email: string; password_hash: string }[]>`
      select email, password_hash from users where email = 'owner@example.com'`;
    expect(row?.email).toBe("owner@example.com");
    expect(row?.password_hash).not.toContain(PASSWORD);
  });

  it("logs in, stores only the token's SHA-256, and resolves the session for 12 hours", async () => {
    const now = new Date("2026-12-06T12:00:00Z");
    const result = await login(app, " OWNER@example.com ", PASSWORD, now);
    if (!result.ok) throw new Error("login failed");
    expect(result.user).toMatchObject({ tenantId: DEMO_TENANT_ID, role: "owner" });
    expect(result.expiresAt.getTime() - now.getTime()).toBe(SESSION_TTL_MS);

    const token = result.cookie.split(".")[1] ?? "";
    const stored = await owner<{ token_hash: string }[]>`select token_hash from sessions`;
    expect(stored.some((s) => s.token_hash.includes(token))).toBe(false);
    expect(stored.every((s) => /^[0-9a-f]{64}$/.test(s.token_hash))).toBe(true);

    const session = await resolveSession(app, result.cookie, new Date(now.getTime() + 60_000));
    expect(session).toMatchObject({ userId: result.user.userId, email: "owner@example.com" });
    expect(
      await resolveSession(app, result.cookie, new Date(now.getTime() + SESSION_TTL_MS + 1)),
    ).toBeNull();
  });

  it("rejects a cookie whose tenant part was swapped for another tenant", async () => {
    const result = await login(app, "owner@example.com", PASSWORD);
    if (!result.ok) throw new Error("login failed");
    const token = result.cookie.split(".")[1];
    expect(await resolveSession(app, `${otherTenant}.${token}`)).toBeNull();
    expect(await resolveSession(app, "garbage")).toBeNull();
    expect(await resolveSession(app, undefined)).toBeNull();
  });

  it("logout deletes the session and audits it", async () => {
    const result = await login(app, "owner@example.com", PASSWORD);
    if (!result.ok) throw new Error("login failed");
    expect(await endSession(app, result.cookie)).toBe(true);
    expect(await resolveSession(app, result.cookie)).toBeNull();
    expect(await endSession(app, result.cookie)).toBe(false);
    const rows = await listAudit(app, DEMO_TENANT_ID);
    expect(rows.some((r) => r.action === "logout" && r.userId === result.user.userId)).toBe(true);
  });

  it("audits login success and failure, with no password or email in meta", async () => {
    await login(app, "owner@example.com", "a wrong password");
    const rows = await listAudit(app, DEMO_TENANT_ID);
    const failure = rows.find((r) => r.action === "login_failure");
    expect(failure?.meta).toEqual({ reason: "bad_password" });
    expect(rows.some((r) => r.action === "login_success")).toBe(true);
    expect(JSON.stringify(rows.map((r) => r.meta))).not.toMatch(/example\.com|wrong/);
    // The other tenant's audit rows never show up here.
    expect(rows.every((r) => r.userId === null || r.userEmail === "owner@example.com")).toBe(true);
  });

  it(`locks an email after ${LOGIN_MAX_FAILURES} failures in 15 minutes, even with the right password`, async () => {
    const email = "staff@other.test";
    const t0 = new Date("2026-12-06T09:00:00Z");
    for (let i = 0; i < LOGIN_MAX_FAILURES; i++) {
      const r = await login(app, email, "a wrong password", new Date(t0.getTime() + i * 1000));
      expect(r).toEqual({ ok: false, reason: "invalid" });
    }
    const locked = await login(app, email, PASSWORD, new Date(t0.getTime() + 10_000));
    expect(locked).toEqual({ ok: false, reason: "rate_limited" });
    // 15 minutes after the failures, the right password works again.
    const later = await login(app, email, PASSWORD, new Date(t0.getTime() + 16 * 60_000));
    expect(later.ok).toBe(true);
  });

  it("holds the limit under parallel attempts: at most 5 failures are counted (M6)", async () => {
    await createUser(owner, {
      tenantId: otherTenant,
      email: "parallel@other.test",
      password: PASSWORD,
      role: "staff",
    });
    const t0 = new Date("2026-12-06T10:00:00Z");
    const results = await Promise.all(
      Array.from({ length: 12 }, () => login(app, "parallel@other.test", "a wrong password", t0)),
    );
    const reasons = results.map((r) => (r.ok ? "ok" : r.reason));
    expect(reasons.filter((r) => r === "invalid")).toHaveLength(LOGIN_MAX_FAILURES);
    expect(reasons.filter((r) => r === "rate_limited")).toHaveLength(12 - LOGIN_MAX_FAILURES);
    const [row] = await owner<{ n: number }[]>`
      select count(*)::int as n from login_failures where email_hash = ${emailHash("parallel@other.test")}`;
    expect(row?.n).toBe(LOGIN_MAX_FAILURES);
  });

  it("counts failures for unknown emails too, without auditing them anywhere", async () => {
    for (let i = 0; i < LOGIN_MAX_FAILURES; i++) {
      expect((await login(app, "nobody@nowhere.test", "x")).ok).toBe(false);
    }
    expect(await login(app, "nobody@nowhere.test", "x")).toEqual({
      ok: false,
      reason: "rate_limited",
    });
  });

  it("refuses audit meta that looks like PII", async () => {
    await expect(
      audit(app, {
        tenantId: DEMO_TENANT_ID,
        userId: null,
        action: "phone_reveal",
        targetType: "call",
        meta: { phone: "+13175550100" },
      }),
    ).rejects.toThrow(/looks like PII/);
  });

  it("seeds the demo owner only with a password, and resets it on a re-run", async () => {
    await seedDemoOwner(owner, "first demo password");
    expect((await login(app, DEMO_OWNER_EMAIL, "first demo password")).ok).toBe(true);
    await seedDemoOwner(owner, "second demo password");
    expect((await login(app, DEMO_OWNER_EMAIL, "first demo password")).ok).toBe(false);
    expect((await login(app, DEMO_OWNER_EMAIL, "second demo password")).ok).toBe(true);
  });

  it("pnpm user:create reads the password from stdin, never from argv", () => {
    const cli = fileURLToPath(new URL("../src/cli/user-create.ts", import.meta.url));
    const run = (args: string[], input: string) =>
      spawnSync("npx", ["tsx", cli, ...args], {
        input,
        encoding: "utf8",
        env: { ...process.env, DATABASE_URL: url },
      });
    const ok = run(
      ["--tenant", otherTenant, "--email", "new.owner@other.test", "--role", "owner"],
      "piped password 123\n",
    );
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stdout + ok.stderr).not.toContain("piped password");
    const bad = run(["--tenant", otherTenant, "--email", "x@other.test", "--password", "p"], "");
    expect(bad.status).not.toBe(0);
  });

  it("the CLI-created user can log in", async () => {
    const r = await login(app, "new.owner@other.test", "piped password 123");
    expect(r.ok && r.user.tenantId).toBe(otherTenant);
  });
});
