import type { Env } from "../../env";
import { ownerAccountId } from "../auth/owner-account.ts";

/**
 * Pinned CF account for this Worker: env `CF_ACCOUNT_ID`, else D1
 * `owner_config.cf_account_id`, else the stored OAuth grant's account. Does
 * not guess from `GET /zones` — a token often sees zones on every account
 * the user belongs to.
 */
export async function pinnedCfAccountId(env: Env): Promise<string> {
  return (await ownerAccountId(env)) ?? "";
}
