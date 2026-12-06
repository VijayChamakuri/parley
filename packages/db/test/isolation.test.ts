import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSql, runMigrations, type Sql } from "../src";
import { TENANT_TABLES, type TenantSql, type TenantTable } from "../src/tenant";
import { createTempDatabase, testAppUrl } from "../src/testing";

// Tenant isolation under row-level security (ADR 0010). Every test runs as the
// app role (parley_app), the role the gateway and web use. The tests are
// generated from TENANT_TABLES, and a guard test fails if a table with a
// tenant_id column is missing from that list or from forced RLS.

type Ids = Record<TenantTable, string> & { spareCall: string };

const PRIMARY_KEY: Record<TenantTable, string> = {
  tenants: "id",
  calls: "id",
  turns: "id",
  bookings: "id",
  sms_messages: "id",
  recordings: "id",
  users: "id",
  sessions: "id",
  audit_log: "id",
  stripe_events: "event_id",
};

/** One row in every tenant table for `tenant`, written by the owner role. */
async function seedTenant(owner: Sql, name: string): Promise<Ids> {
  const [t] = await owner<
    { id: string }[]
  >`insert into tenants (name) values (${name}) returning id`;
  const tenant = t?.id ?? "";
  const one = async (q: Promise<{ id: string }[]>) => (await q)[0]?.id ?? "";
  const call = await one(owner`
    insert into calls (tenant_id, channel) values (${tenant}, 'phone') returning id`);
  const spareCall = await one(owner`
    insert into calls (tenant_id, channel) values (${tenant}, 'phone') returning id`);
  const turn = await one(owner`
    insert into turns (call_id, tenant_id, idx, role, text)
    values (${call}, ${tenant}, 0, 'caller', 'haircut please') returning id`);
  const booking = await one(owner`
    insert into bookings (tenant_id, call_id, customer_name, customer_phone, service,
                          start_at, end_at, idempotency_key)
    values (${tenant}, ${call}, 'Sam', '+13175550100', 'haircut',
            now() + interval '1 day', now() + interval '1 day 30 min', ${randomUUID()})
    returning id`);
  const sms = await one(owner`
    insert into sms_messages (tenant_id, booking_id, to_phone, body, status, provider)
    values (${tenant}, ${booking}, '+13175550100', 'Booked', 'sent', 'fake') returning id`);
  const recording = await one(owner`
    insert into recordings (tenant_id, call_id, storage, storage_key, format, duration_ms, bytes)
    values (${tenant}, ${call}, 'local', ${`${call}.wav`}, 'wav', 1000, 44) returning id`);
  const user = await one(owner`
    insert into users (tenant_id, email, password_hash, role)
    values (${tenant}, ${`${randomUUID()}@example.com`}, 'x', 'owner') returning id`);
  const session = await one(owner`
    insert into sessions (user_id, tenant_id, token_hash, expires_at)
    values (${user}, ${tenant}, ${randomUUID()}, now() + interval '1 hour') returning id`);
  const audit = await one(owner`
    insert into audit_log (tenant_id, user_id, action, target_type)
    values (${tenant}, ${user}, 'login_success', 'user') returning id`);
  const eventId = `evt_${randomUUID()}`;
  await owner`insert into stripe_events (event_id, tenant_id, type)
              values (${eventId}, ${tenant}, 'customer.subscription.updated')`;
  return {
    tenants: tenant,
    calls: call,
    spareCall,
    turns: turn,
    bookings: booking,
    sms_messages: sms,
    recordings: recording,
    users: user,
    sessions: session,
    audit_log: audit,
    stripe_events: eventId,
  };
}

/** A fresh, otherwise valid row for `ids`'s tenant in `table`. */
function insertRow(tx: TenantSql, table: TenantTable, ids: Ids) {
  const tenant = ids.tenants;
  switch (table) {
    case "tenants":
      return tx`insert into tenants (id, name) values (${randomUUID()}, 'Intruder')`;
    case "calls":
      return tx`insert into calls (tenant_id, channel) values (${tenant}, 'browser')`;
    case "turns":
      return tx`insert into turns (call_id, tenant_id, idx, role)
                values (${ids.calls}, ${tenant}, 99, 'caller')`;
    case "bookings":
      return tx`insert into bookings (tenant_id, customer_name, customer_phone, service,
                                      start_at, end_at, idempotency_key)
                values (${tenant}, 'X', '+13175550199', 'haircut', now() + interval '400 days',
                        now() + interval '400 days 30 min', ${randomUUID()})`;
    case "sms_messages":
      return tx`insert into sms_messages (tenant_id, booking_id, to_phone, body, status, provider)
                values (${tenant}, ${ids.bookings}, '+13175550199', 'x', 'sent', 'fake')`;
    case "recordings":
      return tx`insert into recordings (tenant_id, call_id, storage, storage_key, format,
                                        duration_ms, bytes)
                values (${tenant}, ${ids.spareCall}, 'local', 'x.wav', 'wav', 1, 1)`;
    case "users":
      return tx`insert into users (tenant_id, email, password_hash, role)
                values (${tenant}, ${`${randomUUID()}@example.com`}, 'x', 'staff')`;
    case "sessions":
      return tx`insert into sessions (user_id, tenant_id, token_hash, expires_at)
                values (${ids.users}, ${tenant}, ${randomUUID()}, now() + interval '1 hour')`;
    case "audit_log":
      return tx`insert into audit_log (tenant_id, action, target_type)
                values (${tenant}, 'logout', 'user')`;
    case "stripe_events":
      return tx`insert into stripe_events (event_id, tenant_id, type)
                values (${`evt_${randomUUID()}`}, ${tenant}, 'x')`;
  }
}

const RLS_OR_PRIVILEGE = "42501"; // insufficient_privilege: RLS WITH CHECK or a missing grant

describe("tenant isolation under row-level security (as parley_app)", () => {
  let owner: Sql;
  let app: Sql;
  let drop: () => Promise<void>;
  let a: Ids;
  let b: Ids;
  const privileges = new Map<string, boolean>();

  /** Run fn as the app role, in a transaction scoped to `tenant` (or none). */
  const as = <T>(tenant: string | null, fn: (tx: TenantSql) => Promise<T>): Promise<T> =>
    app.begin(async (tx) => {
      if (tenant) await tx`select set_config('app.tenant_id', ${tenant}, true)`;
      return fn(tx);
    }) as Promise<T>;

  const count = (tx: TenantSql, table: TenantTable, id: string) =>
    tx<{ n: number }[]>`select count(*)::int as n from ${tx(table)}
                        where ${tx(PRIMARY_KEY[table])} = ${id}`.then((r) => r[0]?.n);

  const sqlState = async (work: Promise<unknown>) => {
    try {
      await work;
      return "ok";
    } catch (error) {
      return (error as { code?: string }).code ?? "unknown";
    }
  };

  beforeAll(async () => {
    const temp = await createTempDatabase();
    drop = temp.drop;
    await runMigrations(temp.sql);
    owner = createSql(temp.url, { max: 2 });
    app = createSql(await testAppUrl(temp.url, temp.sql), { max: 1 });
    a = await seedTenant(owner, "Shop A");
    b = await seedTenant(owner, "Shop B");
    for (const { table } of TENANT_TABLES) {
      for (const op of ["UPDATE", "DELETE"]) {
        const [row] = await owner<{ ok: boolean }[]>`
          select has_table_privilege('parley_app', ${table}, ${op}) as ok`;
        privileges.set(`${table}:${op}`, row?.ok ?? false);
      }
    }
  });

  afterAll(async () => {
    await app?.end();
    await owner?.end();
    await drop?.();
  });

  describe.each(TENANT_TABLES.map((t) => t.table))("%s", (table) => {
    it("tenant A sees its own row (control)", async () => {
      expect(await as(a.tenants, (tx) => count(tx, table, a[table]))).toBe(1);
    });

    it("SELECT of tenant B's row as tenant A returns 0", async () => {
      expect(await as(a.tenants, (tx) => count(tx, table, b[table]))).toBe(0);
    });

    it("UPDATE of tenant B's row as tenant A affects 0", async () => {
      const key = PRIMARY_KEY[table];
      const result = await sqlState(
        as(a.tenants, async (tx) => {
          const res = await tx`update ${tx(table)} set ${tx(key)} = ${tx(key)}
                               where ${tx(key)} = ${b[table]}`;
          expect(res.count).toBe(0);
        }),
      );
      // Tables the app may not update at all refuse outright, which is stricter.
      expect(result).toBe(privileges.get(`${table}:UPDATE`) ? "ok" : RLS_OR_PRIVILEGE);
      expect(await as(b.tenants, (tx) => count(tx, table, b[table]))).toBe(1);
    });

    it("DELETE of tenant B's row as tenant A affects 0", async () => {
      const key = PRIMARY_KEY[table];
      const result = await sqlState(
        as(a.tenants, async (tx) => {
          const res = await tx`delete from ${tx(table)} where ${tx(key)} = ${b[table]}`;
          expect(res.count).toBe(0);
        }),
      );
      expect(result).toBe(privileges.get(`${table}:DELETE`) ? "ok" : RLS_OR_PRIVILEGE);
      expect(await as(b.tenants, (tx) => count(tx, table, b[table]))).toBe(1);
    });

    it("INSERT of a tenant B row as tenant A is rejected", async () => {
      expect(await sqlState(as(a.tenants, (tx) => insertRow(tx, table, b)))).toBe(RLS_OR_PRIVILEGE);
    });

    it("with no tenant set, returns 0 rows", async () => {
      const total = await as(null, (tx) =>
        tx<{ n: number }[]>`select count(*)::int as n from ${tx(table)}`.then((r) => r[0]?.n),
      );
      expect(total).toBe(0);
    });
  });

  it("returns 0 rows, not an error, on a pooled connection after a tenant transaction", async () => {
    // set_config(..., true) leaves '' behind on the connection once the transaction ends.
    await as(a.tenants, (tx) => count(tx, "calls", a.calls));
    const [row] = await app<{ n: number }[]>`select count(*)::int as n from calls`;
    expect(row?.n).toBe(0);
  });

  it("every table with a tenant_id column is in TENANT_TABLES, and every listed table forces RLS", async () => {
    const withTenantId = await owner<{ table_name: string }[]>`
      select table_name from information_schema.columns
      where table_schema = 'public' and column_name = 'tenant_id' order by table_name`;
    const listed = new Set<string>(TENANT_TABLES.map((t) => t.table));
    expect(withTenantId.map((r) => r.table_name).filter((t) => !listed.has(t))).toEqual([]);

    const rls = await owner<
      { relname: string; enabled: boolean; forced: boolean; policies: number }[]
    >`
      select c.relname, c.relrowsecurity as enabled, c.relforcerowsecurity as forced,
             (select count(*)::int from pg_policy p where p.polrelid = c.oid) as policies
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind = 'r'`;
    const byTable = new Map(rls.map((r) => [r.relname, r]));
    for (const { table } of TENANT_TABLES) {
      expect(byTable.get(table), table).toMatchObject({ enabled: true, forced: true });
      expect(byTable.get(table)?.policies, table).toBeGreaterThan(0);
    }
  });

  it("the app role cannot bypass RLS", async () => {
    const [role] = await owner<{ rolsuper: boolean; rolbypassrls: boolean }[]>`
      select rolsuper, rolbypassrls from pg_roles where rolname = 'parley_app'`;
    expect(role).toEqual({ rolsuper: false, rolbypassrls: false });
  });

  it("audit_log is append-only for the app role: no UPDATE or DELETE, even of its own rows", async () => {
    expect(
      await sqlState(
        as(a.tenants, (tx) => tx`update audit_log set target_type = 'x' where id = ${a.audit_log}`),
      ),
    ).toBe(RLS_OR_PRIVILEGE);
    expect(
      await sqlState(as(a.tenants, (tx) => tx`delete from audit_log where id = ${a.audit_log}`)),
    ).toBe(RLS_OR_PRIVILEGE);
    expect(
      await sqlState(
        as(
          a.tenants,
          (tx) => tx`insert into audit_log (tenant_id, action, target_type)
                     values (${a.tenants}, 'logout', 'user')`,
        ),
      ),
    ).toBe("ok");
  });

  it("the login lookup finds a user by email without a tenant, returning only what login needs", async () => {
    const [user] = await owner<{ email: string }[]>`select email from users where id = ${b.users}`;
    const rows = await as(
      null,
      (tx) =>
        tx<Record<string, unknown>[]>`select * from parley_login_lookup(${user?.email ?? ""})`,
    );
    expect(rows).toHaveLength(1);
    expect(Object.keys(rows[0] ?? {}).sort()).toEqual(["id", "password_hash", "role", "tenant_id"]);
    expect(rows[0]?.tenant_id).toBe(b.tenants);
  });
});
