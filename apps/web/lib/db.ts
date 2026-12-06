// Narrow imports: the package root also pulls in migration code the web app
// does not need (and the bundler cannot resolve).
import { createSql, type Sql } from "@parley/db/client";

// Server-side only: imported by server components and route handlers.

const cache = globalThis as unknown as { parleySql?: Sql; parleySqlUrl?: string };

/**
 * One pooled client per server process (kept across dev hot reloads). It
 * connects as the app role (DATABASE_URL_APP, parley_app), so row-level
 * security limits every query to the signed-in user's tenant (ADR 0010).
 */
export function db(): Sql {
  const url = process.env.DATABASE_URL_APP;
  if (!url) {
    throw new Error("DATABASE_URL_APP is not set. Copy .env.example to .env at the repo root.");
  }
  if (!cache.parleySql || cache.parleySqlUrl !== url) {
    cache.parleySql = createSql(url, { max: 3 });
    cache.parleySqlUrl = url;
  }
  return cache.parleySql;
}
