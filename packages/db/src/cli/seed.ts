import { createDb, createSql } from "../client";
import { loadRootEnv, requireDatabaseUrl } from "../env";
import { DEMO_TENANT_ID, seed } from "../seed";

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
  await seed(createDb(sql));
  console.log(`Seed done. Demo tenant id: ${DEMO_TENANT_ID}`);
} catch (error) {
  console.error(`Seed failed: ${(error as Error).message}`);
  process.exitCode = 1;
} finally {
  await sql.end();
}
