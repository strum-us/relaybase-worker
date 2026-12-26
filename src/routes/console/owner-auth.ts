import { Hono } from "hono";
import type { Env } from "../../env";
import { oauthLogin } from "../../lib/auth/oauth-login";
import { ownerAccountId } from "../../lib/auth/owner-account";
import { issueOwnerLogin, issuePhoneSession, logoutOwner, refreshOwner } from "../../lib/auth/owner-auth";
import { requireConsoleSession } from "../../lib/auth/auth";
import { usePhoneCode } from "../../lib/auth/phone-codes";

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
 * POST /console/phone-login
 *
 * Public. The owner's iPhone trades a one-time code (POST /mail/phone-codes) for
 * its own mail session. Body: { code, phone? }.
 * 200 { accessToken, refreshToken, expiresIn } · 401 { code: "expired" }
 */
consoleOwnerAuth.post("/phone-login", async (c) => {
  const body = (await c.req.json().catch(() => null)) as { code?: unknown; phone?: unknown } | null;
  if (typeof body?.code !== "string" || !body.code) return c.json({ error: "code is required" }, 400);
  const phone = (typeof body.phone === "string" && body.phone.trim().slice(0, 80)) || "iPhone";
  if (!c.env.RELAYBASE_DB) return c.json({ error: "Database not configured" }, 503);
  c.header("Cache-Control", "no-store");
  if (!(await usePhoneCode(c.env.RELAYBASE_DB, body.code, phone))) {
    return c.json({ error: "This code expired. Make a new one on the web.", code: "expired" }, 401);
  }
  const session = await issuePhoneSession(c.env, phone);
  if ("error" in session) return c.json({ error: session.error }, session.status);
  return c.json(session);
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
