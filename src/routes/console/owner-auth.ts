import { Hono } from "hono";
import type { Env } from "../../env";
import { oauthLogin } from "../../lib/auth/oauth-login";
import { ownerAccountId } from "../../lib/auth/owner-account";
import { issueOwnerLogin, logoutOwner, refreshOwner } from "../../lib/auth/owner-auth";
import { requireConsoleSession } from "../../lib/auth/auth";

const consoleOwnerAuth = new Hono<{ Bindings: Env }>();

/**
 * POST /console/oauth-login
 *
 * Public. Owner sign-in with Cloudflare OAuth. Body: { cfAccessToken, label? }.
 * The token must see this Worker's pinned account (env CF_ACCOUNT_ID → D1
 * owner_config.cf_account_id → cf_grant.account_id).
 * 200 { ok, mailAccessToken, mailRefreshToken, consoleRefreshToken, mailExpiresIn, cfAccountId }
 * 409 { code: "not_installed" } · 401 { code: "wrong_account" }
 */
consoleOwnerAuth.post("/oauth-login", async (c) => {
  let body: { cfAccessToken?: unknown; label?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON", code: "invalid_request" }, 400);
  }
  const result = await oauthLogin(
    c.env,
    {
      cfAccessToken: typeof body.cfAccessToken === "string" ? body.cfAccessToken : "",
      label: typeof body.label === "string" ? body.label.slice(0, 80) : null,
    },
    { issue: (label) => issueOwnerLogin(c.env, label) },
  );
  if ("error" in result) {
    return c.json({ error: result.error, code: result.code }, result.status);
  }
  return c.json({ ok: true, ...result.result });
});

/**
 * POST /console/refresh
 *
 * Body: { refreshToken, scope: "mail" | "console" }. Rotates the refresh token;
 * returns a scoped access + refresh pair.
 */
consoleOwnerAuth.post("/refresh", async (c) => {
  let body: { refreshToken?: string; scope?: string };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON" }, 400);
  }
  const refreshToken = body.refreshToken?.trim() ?? "";
  if (!refreshToken) return c.json({ error: "refreshToken is required" }, 400);
  const scopeRaw = body.scope?.trim() ?? "console";
  if (scopeRaw !== "mail" && scopeRaw !== "console") {
    return c.json({ error: "scope must be mail or console" }, 400);
  }
  const result = await refreshOwner(c.env, refreshToken, scopeRaw);
  if ("error" in result) {
    return c.json({ error: result.error }, result.status);
  }
  return c.json({ ok: true, ...result.result });
});

/**
 * POST /console/logout
 *
 * Requires an owner session. Body: { refreshToken }.
 */
consoleOwnerAuth.post("/logout", async (c) => {
  const denied = await requireConsoleSession(c);
  if (denied) return denied;
  let body: { refreshToken?: string };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON" }, 400);
  }
  const refreshToken = body.refreshToken?.trim() ?? "";
  if (refreshToken) await logoutOwner(c.env, refreshToken);
  return c.json({ ok: true });
});

/**
 * GET /console/auth-status
 *
 * Public probe: whether this Worker has an owner (a pinned Cloudflare
 * account) and how to sign in.
 */
consoleOwnerAuth.get("/auth-status", async (c) => {
  const cfAccountId = await ownerAccountId(c.env);
  return c.json({
    ok: true,
    ownerConfigured: Boolean(cfAccountId),
    cfAccountId,
    authMethods: ["cloudflare"],
  });
});

export { consoleOwnerAuth };
