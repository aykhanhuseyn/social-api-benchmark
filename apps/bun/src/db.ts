/** PostgreSQL pool (Bun.sql). Prepared statements are on by default. */
import { SQL } from "bun";
import { config } from "./config.ts";

export const sql = new SQL({
  url: config.databaseUrl,
  max: config.workerPoolMax,
  idleTimeout: 0,
  connectionTimeout: 10,
  prepare: true,
  // SPEC §9: statement timeout <= 30 s (server default is also 30 s).
  connection: { statement_timeout: "30000", application_name: "social-bun" },
});

export type Sql = typeof sql;

/** SQLSTATE of a Postgres error, or undefined. */
export function pgCode(err: unknown): string | undefined {
  if (err instanceof SQL.PostgresError) return err.errno;
  return undefined;
}

export const UNIQUE_VIOLATION = "23505";
export const FK_VIOLATION = "23503";

/** int8 / numeric columns arrive as strings; convert to a JS number. */
export function num(v: unknown): number {
  return typeof v === "number" ? v : Number(v);
}

export async function waitForDb(deadline: number): Promise<void> {
  for (;;) {
    try {
      await sql`SELECT 1`;
      return;
    } catch (err) {
      if (Date.now() > deadline) throw err;
      await Bun.sleep(1000);
    }
  }
}
