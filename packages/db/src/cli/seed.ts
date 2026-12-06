import { MIN_PASSWORD_LENGTH } from "../auth";
import { createDb, createSql } from "../client";
import { loadRootEnv, requireDatabaseUrl } from "../env";
import { DEMO_OWNER_EMAIL, DEMO_TENANT_ID, seed, seedDemoOwner } from "../seed";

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
  const password = process.env.DEMO_OWNER_PASSWORD;
  if (password && password.length < MIN_PASSWORD_LENGTH) {
    console.error(
      `DEMO_OWNER_PASSWORD must be at least ${MIN_PASSWORD_LENGTH} characters; the demo owner was not created or changed.`,
    );
    process.exitCode = 1;
  } else if (password) {
    await seedDemoOwner(sql, password);
    console.log(`Demo owner ${DEMO_OWNER_EMAIL} can log in with DEMO_OWNER_PASSWORD.`);
  } else {
    console.log(
      "Skipped the demo owner: DEMO_OWNER_PASSWORD is not set. Set it in .env, or run pnpm user:create.",
    );
  }
} catch (error) {
  console.error(`Seed failed: ${(error as Error).message}`);
  process.exitCode = 1;
} finally {
  await sql.end();
}
