import { createSql } from "../client";
import { loadRootEnv, requireDatabaseUrl } from "../env";
import { runMigrations } from "../migrate";

loadRootEnv();

let url: string;
try {
  url = requireDatabaseUrl();
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}

const sql = createSql(url, { max: 1 });
try {
  await runMigrations(sql);
  console.log("Migrations applied.");
} catch (error) {
  console.error(`Migration failed: ${(error as Error).message}`);
  process.exitCode = 1;
} finally {
  await sql.end();
}
