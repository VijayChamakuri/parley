import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, DEMO_TENANT_ID, runMigrations, type Sql, seed } from "../src";
import { createTempDatabase } from "./helpers";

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
});
