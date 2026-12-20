import type { Context } from "hono";
import type { Env } from "../../env";
import { createAppDb } from "../../../db/app";
import { resolveKey } from "./keys";
import { resolveCfAccountIdFromToken } from "../cloudflare/cloudflare-account.ts";
import { verifyAccessToken, type OwnerScope } from "./owner-auth";
import { verifyCfTokenAccount } from "./cf-proof.ts";
import { ownerAccountId, rememberOwnerAccount } from "./owner-account.ts";

export function extractBearerToken(authHeader: string | undefined): string | null {
  if (!authHeader) return null;
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() ?? null;
}

/**
 * Validate an owner access token for the given scope (mail vs console).
 * Returns null on success, or a 401 Response on failure.
 */
export async function requireOwnerSession(
  c: Context<{ Bindings: Env }>,
  scope: OwnerScope,
): Promise<Response | null> {
  const token = extractBearerToken(c.req.header("Authorization"));
  if (!token) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  const pepper = c.env.AUTH_PEPPER?.trim() ?? "";
  if (!pepper) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  const payload = await verifyAccessToken(pepper, token);
  if (!payload) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  if (payload.scope !== undefined && payload.scope !== scope) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  // Legacy unscoped tokens: allow on console routes only.
  if (payload.scope === undefined && scope !== "console") {
    return c.json({ error: "Unauthorized" }, 401);
  }
  // Owner configured = this Worker knows its Cloudflare account (env → D1 → grant).
  if (!(await ownerAccountId(c.env))) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  return null;
}

export function requireConsoleSession(
  c: Context<{ Bindings: Env }>,
): Promise<Response | null> {
  return requireOwnerSession(c, "console");
}

export function requireMailSession(
  c: Context<{ Bindings: Env }>,
): Promise<Response | null> {
  return requireOwnerSession(c, "mail");
}

/**
 * Bootstrap auth for install-time endpoints (init-db, migrate-db, setup-admin).
 * Allowed only when no owner is configured yet AND the body/secret proves
 * knowledge of AUTH_PEPPER. Once an owner exists, these endpoints require a
 * normal owner session or Cloudflare account proof.
 */
export async function requirePepperBootstrap(
  c: Context<{ Bindings: Env }>,
): Promise<Response | null> {
  const pepper = c.env.AUTH_PEPPER?.trim() ?? "";
  if (!pepper) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  const provided = c.req.header("X-Auth-Pepper")?.trim() ?? "";
  if (!provided || provided !== pepper) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  return null;
}

/**
 * Cloudflare OAuth access token (`X-Cf-Access-Token`) that can prove this
 * Worker's CF account. Pin order: env `CF_ACCOUNT_ID` → D1
 * `owner_config.cf_account_id` → `cf_grant.account_id` → `GET /accounts`
 * only when that token sees exactly one account (first install, nothing
 * pinned yet). The proven account is remembered on `owner_config`.
 */
export async function requireCfAccountProof(
  c: Context<{ Bindings: Env }>,
): Promise<Response | null> {
  const token = c.req.header("X-Cf-Access-Token")?.trim() ?? "";
  if (!token) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  const pinned = await ownerAccountId(c.env);
  const expected = pinned ?? (await resolveCfAccountIdFromToken(token)) ?? "";
  if (!expected) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  const verified = await verifyCfTokenAccount(token, expected);
  if (!verified.ok) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  await rememberOwnerAccount(c.env, expected);
  return null;
}

/**
 * init-db / migrate-db auth: console session, CF OAuth account proof
 * (desktop install / upgrade), or AUTH_PEPPER bootstrap (install / reinstall).
 */
export async function requireSchemaAuth(
  c: Context<{ Bindings: Env }>,
  _hasOwner?: boolean,
): Promise<Response | null> {
  if (!(await requireConsoleSession(c))) return null;
  if (!(await requireCfAccountProof(c))) return null;
  if (!(await requirePepperBootstrap(c))) return null;
  return c.json({ error: "Unauthorized" }, 401);
}

export async function requireApiKey(
  c: Context<{ Bindings: Env }>,
): Promise<{ record: import("./keys").KeyRecord } | Response> {
  const token = extractBearerToken(c.req.header("Authorization"));
  if (!token) {
    return c.json({ error: "Unauthorized" }, 401);
  }

  const record = await resolveKey(createAppDb(c.env.RELAYBASE_DB), token);
  if (!record) {
    return c.json({ error: "Invalid or inactive API key" }, 401);
  }

  return { record };
}
