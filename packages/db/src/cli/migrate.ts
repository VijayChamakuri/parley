import { createSql } from "../client";
import { loadRootEnv, requireDatabaseUrl } from "../env";
import { runMigrations } from "../migrate";
import { setAppRolePassword } from "../tenant";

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
  // The app role (DATABASE_URL_APP) logs in with POSTGRES_APP_PASSWORD (ADR 0010).
  const appPassword = process.env.POSTGRES_APP_PASSWORD;
  if (appPassword) {
    await setAppRolePassword(sql, appPassword);
    console.log("App role parley_app password set from POSTGRES_APP_PASSWORD.");
  } else {
    console.warn(
      "POSTGRES_APP_PASSWORD is not set, so parley_app has no password and DATABASE_URL_APP cannot log in. Copy it from .env.example.",
    );
  }
} catch (error) {
  console.error(`Migration failed: ${(error as Error).message}`);
  process.exitCode = 1;
} finally {
  await sql.end();
}
