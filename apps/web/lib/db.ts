// Narrow imports: the package root also pulls in migration code the web app
// does not need (and the bundler cannot resolve).
import { createSql, type Sql } from "@parley/db/client";
import { DEMO_TENANT_ID } from "@parley/db/constants";

// Server-side only: imported by server components, never by client ones.

/**
 * The tenant the dashboard shows. There is no auth until M5, so this is
 * always the demo tenant; every query still filters by it.
 */
export const DASHBOARD_TENANT_ID = DEMO_TENANT_ID;

const cache = globalThis as unknown as { parleySql?: Sql };

/** One pooled client per server process (kept across dev hot reloads). */
export function db(): Sql {
  if (!cache.parleySql) {
    const url = process.env.DATABASE_URL;
    if (!url)
      throw new Error("DATABASE_URL is not set. Copy .env.example to .env at the repo root.");
    cache.parleySql = createSql(url, { max: 3 });
  }
  return cache.parleySql;
}
