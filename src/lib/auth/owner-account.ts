import { normalizeCfAccountId } from "../cloudflare/cf-account-id.ts";

/**
 * The Cloudflare account that owns this Worker. Owner sign-in is Cloudflare
 * OAuth: whoever proves this account is the owner, so "owner configured"
 * means "this Worker knows its account".
 *
 * Order: env `CF_ACCOUNT_ID` (set at install) → D1 `owner_config.cf_account_id`
 * → the stored OAuth grant's `cf_grant.account_id`. Raw D1 (no Drizzle) so it
 * also runs under `node --test`.
 */
type AccountEnv = { CF_ACCOUNT_ID?: string; RELAYBASE_DB?: D1Database };

export function pickOwnerAccount(
  fromEnv: string | null | undefined,
  fromConfig: string | null | undefined,
  fromGrant: string | null | undefined,
): string | null {
  return (
    normalizeCfAccountId(fromEnv) ??
    normalizeCfAccountId(fromConfig) ??
    normalizeCfAccountId(fromGrant)
  );
}

async function readColumn(db: D1Database, sql: string): Promise<string | null> {
  try {
    const row = await db.prepare(sql).first<{ v: string | null }>();
    return row?.v ?? null;
  } catch {
    // Table missing (empty D1, or a grant never stored yet).
    return null;
  }
}

/** The pinned account id, or null when this Worker has none yet (not installed). */
export async function ownerAccountId(env: AccountEnv): Promise<string | null> {
  const fromEnv = normalizeCfAccountId(env.CF_ACCOUNT_ID);
  if (fromEnv) return fromEnv;
  const db = env.RELAYBASE_DB;
  if (!db) return null;
  const fromConfig = await readColumn(db, "SELECT cf_account_id AS v FROM owner_config WHERE id = 1");
  if (normalizeCfAccountId(fromConfig)) return normalizeCfAccountId(fromConfig);
  const fromGrant = await readColumn(db, "SELECT account_id AS v FROM cf_grant WHERE id = 1");
  return pickOwnerAccount(null, null, fromGrant);
}

/** Remember the account on `owner_config` (best effort; env and grant stay authoritative). */
export async function rememberOwnerAccount(env: AccountEnv, accountId: string): Promise<void> {
  const db = env.RELAYBASE_DB;
  const id = normalizeCfAccountId(accountId);
  if (!db || !id) return;
  try {
    await db
      .prepare(
        "INSERT INTO owner_config (id, cf_account_id) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET cf_account_id = excluded.cf_account_id",
      )
      .bind(id)
      .run();
  } catch (err) {
    console.warn("Could not persist cf_account_id on owner_config", err);
  }
}
