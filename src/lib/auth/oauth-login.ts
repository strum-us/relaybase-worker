import { verifyCfTokenAccount } from "./cf-proof.ts";
import { ownerAccountId, rememberOwnerAccount } from "./owner-account.ts";

/**
 * Owner sign-in with Cloudflare OAuth (`POST /console/oauth-login`). The app
 * sends the access token of the owner's Cloudflare session; the token must see
 * the account this Worker is pinned to. There is no other owner secret.
 */

/** Same token pair the app has always stored, plus the proven account. */
export type OwnerLoginResult = {
  mailAccessToken: string;
  mailRefreshToken: string;
  consoleRefreshToken: string;
  mailExpiresIn: number;
  cfAccountId: string | null;
};

export type OwnerLoginTokens = Omit<OwnerLoginResult, "cfAccountId">;

export type OAuthLoginError = {
  error: string;
  code: "invalid_request" | "not_installed" | "wrong_account" | "unavailable";
  status: 400 | 401 | 409 | 503;
};

type LoginEnv = { CF_ACCOUNT_ID?: string; RELAYBASE_DB?: D1Database };

export async function oauthLogin(
  env: LoginEnv,
  input: { cfAccessToken: string; label?: string | null },
  deps: {
    issue: (label: string | null) => Promise<OwnerLoginTokens | { error: string; status: 503 }>;
    fetcher?: typeof fetch;
  },
): Promise<{ result: OwnerLoginResult } | OAuthLoginError> {
  const token = input.cfAccessToken.trim();
  if (!token) return { error: "cfAccessToken is required", code: "invalid_request", status: 400 };

  const expected = await ownerAccountId(env);
  if (!expected) {
    return {
      error: "This Worker has no Cloudflare account yet. Install it from the Relaybase app.",
      code: "not_installed",
      status: 409,
    };
  }

  const verified = await verifyCfTokenAccount(token, expected, deps.fetcher);
  if (!verified.ok) {
    return {
      error: "This Cloudflare sign-in cannot see the account that owns this Worker.",
      code: "wrong_account",
      status: 401,
    };
  }

  await rememberOwnerAccount(env, expected);
  const issued = await deps.issue(input.label?.trim() || null);
  if ("error" in issued) return { error: issued.error, code: "unavailable", status: 503 };
  return { result: { ...issued, cfAccountId: expected } };
}
