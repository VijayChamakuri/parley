import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema";

export type Sql = postgres.Sql;

export interface ClientOptions {
  /** Max pooled connections. */
  max?: number;
  /** Seconds to wait for a TCP connection before failing. */
  connectTimeout?: number;
}

export function createSql(url: string, options: ClientOptions = {}): Sql {
  return postgres(url, {
    max: options.max ?? 5,
    connect_timeout: options.connectTimeout ?? 5,
    idle_timeout: 30,
    onnotice: () => {},
  });
}

export function createDb(sql: Sql) {
  return drizzle(sql, { schema });
}

export type Db = ReturnType<typeof createDb>;
