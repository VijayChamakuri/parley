import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { DEMO_BUSINESS_CONFIG, DEMO_TIME_ZONE } from "@parley/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, DEMO_TENANT_ID, MIGRATIONS_FOLDER, runMigrations, type Sql, seed } from "../src";
import { createTempDatabase } from "../src/testing";

describe("database", () => {
  let sql: Sql;
  let drop: () => Promise<void>;

  beforeAll(async () => {
    ({ sql, drop } = await createTempDatabase());
  });

  afterAll(async () => {
    await drop?.();
  });

  it("starts empty", async () => {
    const rows =
      await sql`select table_name from information_schema.tables where table_schema = 'public'`;
    expect(rows).toHaveLength(0);
  });

  it("applies migrations to an empty database", async () => {
    await runMigrations(sql);
    const rows = await sql<{ table_name: string }[]>`
      select table_name from information_schema.tables
      where table_schema = 'public' order by table_name`;
    expect(rows.map((r) => r.table_name)).toEqual([
      "audit_log",
      "bookings",
      "calls",
      "login_failures",
      "recordings",
      "sessions",
      "sms_messages",
      "stripe_events",
      "tenants",
      "turns",
      "users",
    ]);

    const timingColumns = await sql<{ column_name: string; datetime_precision: number }[]>`
      select column_name, datetime_precision from information_schema.columns
      where table_name = 'turns' and starts_with(column_name, 't_') order by ordinal_position`;
    expect(timingColumns).toEqual([
      { column_name: "t_speech_end", datetime_precision: 3 },
      { column_name: "t_asr_final", datetime_precision: 3 },
      { column_name: "t_llm_first_token", datetime_precision: 3 },
      { column_name: "t_tts_first_byte", datetime_precision: 3 },
      { column_name: "t_playback_start", datetime_precision: 3 },
      { column_name: "t_barge_in_start", datetime_precision: 3 },
      { column_name: "t_playback_stop", datetime_precision: 3 },
      { column_name: "t_tool_start", datetime_precision: 3 },
      { column_name: "t_tool_end", datetime_precision: 3 },
    ]);
  });

  it("re-running migrations is a no-op", async () => {
    await expect(runMigrations(sql)).resolves.toBeUndefined();
  });

  it("running the seed twice leaves exactly one demo tenant", async () => {
    const db = createDb(sql);
    await seed(db);
    await seed(db);
    const rows = await sql<{ id: string; timezone: string; business_config: unknown }[]>`
      select id, timezone, business_config from tenants`;
    expect(rows).toEqual([
      { id: DEMO_TENANT_ID, timezone: DEMO_TIME_ZONE, business_config: DEMO_BUSINESS_CONFIG },
    ]);
  });

  it("rejects a turn whose tenant differs from its call's tenant", async () => {
    const [other] = await sql<{ id: string }[]>`
      insert into tenants (name) values ('Other Tenant') returning id`;
    const [call] = await sql<{ id: string }[]>`
      insert into calls (tenant_id, channel) values (${DEMO_TENANT_ID}, 'browser') returning id`;

    await expect(
      sql`insert into turns (call_id, tenant_id, idx, role, text)
          values (${call?.id ?? ""}, ${other?.id ?? ""}, 0, 'caller', 'hi')`,
    ).rejects.toMatchObject({ code: "23503", constraint_name: "turns_call_id_tenant_id_calls_fk" });

    // The matching tenant is accepted.
    await sql`insert into turns (call_id, tenant_id, idx, role, text)
              values (${call?.id ?? ""}, ${DEMO_TENANT_ID}, 0, 'caller', 'hi')`;
    const [{ count } = { count: 0 }] = await sql<{ count: number }[]>`
      select count(*)::int as count from turns where call_id = ${call?.id ?? ""}`;
    expect(count).toBe(1);
  });

  it("only allows interrupted = true when end_reason is barge_in", async () => {
    const [call] = await sql<{ id: string }[]>`
      insert into calls (tenant_id, channel) values (${DEMO_TENANT_ID}, 'browser') returning id`;
    // barge_in rows carry a source so only the interrupted rule is under test.
    const insert = (idx: number, endReason: string, interrupted: boolean) =>
      sql`insert into turns (call_id, tenant_id, idx, role, text, end_reason, interrupted, barge_in_source)
          values (${call?.id ?? ""}, ${DEMO_TENANT_ID}, ${idx}, 'agent', 'x', ${endReason}, ${interrupted},
                  ${endReason === "barge_in" ? "partial" : null})`;

    await insert(0, "barge_in", true);
    await insert(1, "superseded", false);
    await insert(2, "call_ended", false);
    await expect(insert(3, "superseded", true)).rejects.toMatchObject({
      constraint_name: "turns_interrupted_matches_end_reason",
    });
    await expect(insert(4, "barge_in", false)).rejects.toMatchObject({
      constraint_name: "turns_interrupted_matches_end_reason",
    });
  });

  it("requires barge_in_source exactly for barge_in turns", async () => {
    const [call] = await sql<{ id: string }[]>`
      insert into calls (tenant_id, channel) values (${DEMO_TENANT_ID}, 'browser') returning id`;
    const insert = (idx: number, endReason: string, source: string | null) =>
      sql`insert into turns (call_id, tenant_id, idx, role, text, end_reason, interrupted, barge_in_source)
          values (${call?.id ?? ""}, ${DEMO_TENANT_ID}, ${idx}, 'agent', 'x', ${endReason},
                  ${endReason === "barge_in"}, ${source})`;
    await insert(0, "barge_in", "partial");
    await insert(1, "completed", null);
    await expect(insert(2, "barge_in", null)).rejects.toMatchObject({
      constraint_name: "turns_barge_in_source_matches_end_reason",
    });
    await expect(insert(3, "completed", "final")).rejects.toMatchObject({
      constraint_name: "turns_barge_in_source_matches_end_reason",
    });
  });
});

describe("migration 0003 on a database with 0002 data", () => {
  it("applies over existing barge_in rows that have no source, and checks new rows", async () => {
    const { sql: db, drop } = await createTempDatabase();
    try {
      // A copy of the migrations folder that stops at 0002.
      const dir = mkdtempSync(join(os.tmpdir(), "parley-migrations-"));
      cpSync(MIGRATIONS_FOLDER, dir, { recursive: true });
      const journalPath = join(dir, "meta", "_journal.json");
      const journal = JSON.parse(readFileSync(journalPath, "utf8"));
      journal.entries = journal.entries.filter((e: { idx: number }) => e.idx <= 2);
      writeFileSync(journalPath, JSON.stringify(journal));
      await runMigrations(db, dir);
      // The schema as of 0002 (today's seed writes later columns).
      await db`insert into tenants (id, name) values (${DEMO_TENANT_ID}, 'Demo Barbershop')`;

      const [call] = await db<{ id: string }[]>`
        insert into calls (tenant_id, channel) values (${DEMO_TENANT_ID}, 'browser') returning id`;
      await db`insert into turns (call_id, tenant_id, idx, role, text, end_reason, interrupted)
               values (${call?.id ?? ""}, ${DEMO_TENANT_ID}, 1, 'agent', 'old', 'barge_in', true)`;

      await runMigrations(db); // all migrations, including 0003

      const [old] = await db`select barge_in_source from turns where idx = 1`;
      expect(old?.barge_in_source).toBeNull();
      await expect(
        db`insert into turns (call_id, tenant_id, idx, role, text, end_reason, interrupted)
           values (${call?.id ?? ""}, ${DEMO_TENANT_ID}, 3, 'agent', 'new', 'barge_in', true)`,
      ).rejects.toMatchObject({ constraint_name: "turns_barge_in_source_matches_end_reason" });
    } finally {
      await drop();
    }
  });
});

describe("migration 0005 on a database with M2 data", () => {
  it("preserves M2 call and booking rows and enforces recording ownership", async () => {
    const { sql: db, drop } = await createTempDatabase();
    const dir = mkdtempSync(join(os.tmpdir(), "parley-migrations-"));
    try {
      cpSync(MIGRATIONS_FOLDER, dir, { recursive: true });
      const journalPath = join(dir, "meta", "_journal.json");
      const journal = JSON.parse(readFileSync(journalPath, "utf8"));
      journal.entries = journal.entries.filter((entry: { idx: number }) => entry.idx <= 4);
      writeFileSync(journalPath, JSON.stringify(journal));
      await runMigrations(db, dir);
      // An M2-era tenant row: today's seed writes columns these migrations lack.
      await db`insert into tenants (id, name) values (${DEMO_TENANT_ID}, 'Demo Barbershop')`;
      const [call] = await db<{ id: string }[]>`
        insert into calls (tenant_id, channel, outcome)
        values (${DEMO_TENANT_ID}, 'browser', 'booked') returning id`;
      const callId = call?.id ?? "";
      await db`insert into bookings (tenant_id, call_id, customer_name, customer_phone,
                   service, start_at, end_at, idempotency_key)
               values (${DEMO_TENANT_ID}, ${callId}, 'Test Caller', '+13175550100',
                   'haircut', now(), now() + interval '30 min', 'm2-booking')`;

      await runMigrations(db);
      const [old] =
        await db`select c.channel, c.outcome, c.caller_phone, c.provider_call_id, b.service
        from calls c join bookings b on b.call_id = c.id where c.id = ${callId}`;
      expect(old).toEqual({
        channel: "browser",
        outcome: "booked",
        caller_phone: null,
        provider_call_id: null,
        service: "haircut",
      });
      const [other] = await db<
        { id: string }[]
      >`insert into tenants (name) values ('Other') returning id`;
      await expect(db`insert into recordings (tenant_id, call_id, storage, storage_key, format, duration_ms, bytes)
        values (${other?.id ?? ""}, ${callId}, 'local', 'test.wav', 'wav', 200, 6444)`).rejects.toMatchObject(
        {
          code: "23503",
          constraint_name: "recordings_call_id_tenant_id_calls_fk",
        },
      );
      await expect(db`insert into calls (tenant_id, channel, caller_phone)
        values (${DEMO_TENANT_ID}, 'phone', '3175550100')`).rejects.toMatchObject({
        code: "23514",
        constraint_name: "calls_caller_phone_e164",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await drop();
    }
  });
});
