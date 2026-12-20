// @ts-ignore node:test types are not bundled under @cloudflare/workers-types
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { oauthLogin, type OwnerLoginTokens } from "./oauth-login.ts";
import { ownerAccountId, pickOwnerAccount } from "./owner-account.ts";
import { normalizeCfAccountId } from "../cloudflare/cf-account-id.ts";
import { CF_GRANT_SQL, OWNER_CONFIG_SQL, sqliteD1 } from "./sqlite-d1.test.ts";

const A = "3adf03d991843094a7343eebc0a98007";
const B = "0123456789abcdef0123456789abcdef";

const tokens: OwnerLoginTokens = {
  mailAccessToken: "mail-access",
  mailRefreshToken: "mail-refresh",
  consoleRefreshToken: "console-refresh",
  mailExpiresIn: 3600,
};

/** Cloudflare `GET /accounts/{id}` that only knows `visible`. */
function cfFetch(visible: string): typeof fetch {
  return (async (url: string | URL | Request) => {
    const id = String(url).split("/accounts/")[1] ?? "";
    const ok = id === visible;
    return new Response(JSON.stringify(ok ? { success: true, result: { id } } : { success: false, result: null }), {
      status: ok ? 200 : 403,
    });
  }) as typeof fetch;
}

describe("owner account pin", () => {
  it("prefers env, then owner_config, then the grant", async () => {
    assert.equal(pickOwnerAccount(A, B, B), A);
    assert.equal(pickOwnerAccount("CF_ACCOUNT_ID", B, A), B);
    assert.equal(pickOwnerAccount(null, null, A), A);
    assert.equal(pickOwnerAccount(null, null, null), null);

    const onlyGrant = sqliteD1(`${OWNER_CONFIG_SQL}${CF_GRANT_SQL}
      INSERT INTO cf_grant VALUES (1, '${B}', 's', 'c', 'i', 'now');`);
    assert.equal(await ownerAccountId({ RELAYBASE_DB: onlyGrant }), B);
    assert.equal(await ownerAccountId({ CF_ACCOUNT_ID: A, RELAYBASE_DB: onlyGrant }), A);
    // Empty D1 (no tables) → not installed.
    assert.equal(await ownerAccountId({ RELAYBASE_DB: sqliteD1() }), null);
  });
});

describe("POST /console/oauth-login", () => {
  it("answers not_installed when the Worker has no account", async () => {
    const res = await oauthLogin(
      { RELAYBASE_DB: sqliteD1(OWNER_CONFIG_SQL) },
      { cfAccessToken: "tok" },
      { issue: async () => tokens, fetcher: cfFetch(A) },
    );
    assert.ok("error" in res);
    assert.equal(res.code, "not_installed");
    assert.equal(res.status, 409);
  });

  it("answers wrong_account when the token cannot see the pinned account", async () => {
    let issued = false;
    const res = await oauthLogin(
      { CF_ACCOUNT_ID: A, RELAYBASE_DB: sqliteD1(OWNER_CONFIG_SQL) },
      { cfAccessToken: "tok" },
      {
        issue: async () => {
          issued = true;
          return tokens;
        },
        fetcher: cfFetch(B),
      },
    );
    assert.ok("error" in res);
    assert.equal(res.code, "wrong_account");
    assert.equal(res.status, 401);
    assert.equal(issued, false);
  });

  it("signs in and remembers the account when the token proves it", async () => {
    const db = sqliteD1(`${OWNER_CONFIG_SQL}${CF_GRANT_SQL}
      INSERT INTO cf_grant VALUES (1, '${A}', 's', 'c', 'i', 'now');`);
    let label: string | null = "unset";
    const res = await oauthLogin(
      { RELAYBASE_DB: db },
      { cfAccessToken: " tok ", label: " web " },
      {
        issue: async (l) => {
          label = l;
          return tokens;
        },
        fetcher: cfFetch(A),
      },
    );
    assert.ok(!("error" in res));
    assert.deepEqual(res.result, { ...tokens, cfAccountId: A });
    assert.equal(label, "web");
    const row = await db.prepare("SELECT cf_account_id AS v FROM owner_config WHERE id = 1").first<{ v: string }>();
    assert.equal(row?.v, A);
  });

  it("rejects an empty token", async () => {
    const res = await oauthLogin({ CF_ACCOUNT_ID: A }, { cfAccessToken: "  " }, { issue: async () => tokens });
    assert.ok("error" in res);
    assert.equal(res.status, 400);
  });
});

describe("normalizeCfAccountId", () => {
  it("rejects binding placeholder strings", () => {
    assert.equal(normalizeCfAccountId("cf_account_id"), null);
    assert.equal(normalizeCfAccountId("CF_ACCOUNT_ID"), null);
  });

  it("accepts 32-char hex ids", () => {
    assert.equal(normalizeCfAccountId(A), A);
  });
});
