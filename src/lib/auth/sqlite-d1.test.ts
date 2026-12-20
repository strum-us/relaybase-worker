// Test helper (no tests of its own): a minimal D1Database over node:sqlite, enough for
// prepare().bind().first()/run()/all() in the auth modules.
// @ts-ignore node:sqlite types are not bundled under @cloudflare/workers-types
import { DatabaseSync } from "node:sqlite";

export function sqliteD1(setupSql = ""): D1Database {
  const db = new DatabaseSync(":memory:");
  if (setupSql) db.exec(setupSql);
  const statement = (sql: string, params: unknown[] = []) => ({
    bind: (...next: unknown[]) => statement(sql, next),
    first: async <T>() => (db.prepare(sql).get(...params) ?? null) as T | null,
    all: async <T>() => ({ results: db.prepare(sql).all(...params) as T[], success: true, meta: {} }),
    run: async () => {
      const r = db.prepare(sql).run(...params);
      return { success: true, results: [], meta: { changes: Number(r.changes) } };
    },
  });
  return {
    prepare: (sql: string) => statement(sql),
    batch: async (stmts: Array<{ run: () => Promise<unknown> }>) => Promise.all(stmts.map((s) => s.run())),
    exec: async (sql: string) => {
      db.exec(sql);
      return { count: 0, duration: 0 };
    },
  } as unknown as D1Database;
}

export const OWNER_CONFIG_SQL =
  "CREATE TABLE owner_config (id integer PRIMARY KEY NOT NULL, owner_email text, worker_url text, passtoken_salt text, passtoken_hash text, passtoken_prefix text, passtoken_updated_at text, cf_account_id text);";
export const CF_GRANT_SQL =
  "CREATE TABLE cf_grant (id INTEGER PRIMARY KEY, account_id TEXT NOT NULL, scopes TEXT NOT NULL, refresh_ciphertext TEXT NOT NULL, refresh_iv TEXT NOT NULL, updated_at TEXT NOT NULL);";
