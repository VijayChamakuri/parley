import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, DEMO_TENANT_ID, runMigrations, type Sql, seed } from "../src";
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
    expect(rows.map((r) => r.table_name)).toEqual(["calls", "tenants", "turns"]);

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
    ]);
  });

  it("re-running migrations is a no-op", async () => {
    await expect(runMigrations(sql)).resolves.toBeUndefined();
  });

  it("running the seed twice leaves exactly one demo tenant", async () => {
    const db = createDb(sql);
    await seed(db);
    await seed(db);
    const rows = await sql<{ id: string }[]>`select id from tenants`;
    expect(rows).toEqual([{ id: DEMO_TENANT_ID }]);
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
    const insert = (idx: number, endReason: string, interrupted: boolean) =>
      sql`insert into turns (call_id, tenant_id, idx, role, text, end_reason, interrupted)
          values (${call?.id ?? ""}, ${DEMO_TENANT_ID}, ${idx}, 'agent', 'x', ${endReason}, ${interrupted})`;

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
});
