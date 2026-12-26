import type { Env } from "../../env";
import { createAppDb } from "../../../db/app";
import {
  createOwnerSession,
  deleteOwnerSession,
  expireOwnerSessionAt,
  deleteOwnerSessionByHash,
  deleteOwnerSessionsByFamily,
  findOwnerSessionByHash,
} from "../../../db/app/owner-sessions";
import { sha256Hex } from "./crypto";
import { ownerAccountId } from "./owner-account.ts";
import type { OwnerLoginTokens } from "./oauth-login.ts";
import {
  CONSOLE_ACCESS_TTL_SECONDS,
  CONSOLE_REFRESH_TTL_SECONDS,
  generateRefreshToken,
  MAIL_ACCESS_TTL_SECONDS,
  MAIL_REFRESH_TTL_SECONDS,
  scopeFromSessionLabel,
  sessionLabelForScope,
  signAccessToken,
  type AccessPayload,
  type OwnerScope,
} from "./owner-tokens";

/**
 * Owner sessions. The owner proves ownership with Cloudflare OAuth
 * (`/console/oauth-login`, src/lib/auth/oauth-login.ts) or a Studio key
 * (`/console/studio-login`); this module issues and rotates the session
 * tokens. AUTH_PEPPER is only the Worker-internal HMAC key for access tokens.
 */

export {
  ACCESS_TTL_SECONDS,
  CONSOLE_ACCESS_TTL_SECONDS,
  CONSOLE_REFRESH_TTL_SECONDS,
  MAIL_ACCESS_TTL_SECONDS,
  MAIL_REFRESH_TTL_SECONDS,
  signAccessToken,
  verifyAccessToken,
} from "./owner-tokens";
export type { AccessPayload, OwnerScope } from "./owner-tokens";
export type { OwnerLoginResult } from "./oauth-login.ts";

/** HTTP status codes returned by owner-auth helpers. */
type AuthStatus = 401 | 503;
type AuthError = { error: string; status: AuthStatus };

export type OwnerRefreshResult = {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  scope: OwnerScope;
};

const OWNER_SUB = "owner";

function accessTtlForScope(scope: OwnerScope): number {
  return scope === "mail" ? MAIL_ACCESS_TTL_SECONDS : CONSOLE_ACCESS_TTL_SECONDS;
}

function refreshTtlForScope(scope: OwnerScope): number {
  return scope === "mail" ? MAIL_REFRESH_TTL_SECONDS : CONSOLE_REFRESH_TTL_SECONDS;
}

function requirePepper(env: Env): string | AuthError {
  const pepper = env.AUTH_PEPPER?.trim() ?? "";
  if (!pepper) {
    return {
      error: "Worker is missing AUTH_PEPPER. Reinstall it from the Relaybase app so the installer can set it.",
      status: 503,
    };
  }
  return pepper;
}

async function mintScopedAccess(
  pepper: string,
  scope: OwnerScope,
): Promise<{ accessToken: string; expiresIn: number }> {
  const now = Math.floor(Date.now() / 1000);
  const expiresIn = accessTtlForScope(scope);
  const accessPayload: AccessPayload = {
    sub: OWNER_SUB,
    iat: now,
    exp: now + expiresIn,
    jti: crypto.randomUUID(),
    scope,
  };
  const accessToken = await signAccessToken(pepper, accessPayload);
  return { accessToken, expiresIn };
}

async function createScopedRefreshSession(
  db: NonNullable<ReturnType<typeof createAppDb>>,
  scope: OwnerScope,
  label: string | null,
): Promise<string> {
  const refreshToken = generateRefreshToken();
  const refreshHash = await sha256Hex(refreshToken);
  const now = new Date();
  const expiresAt = new Date(
    now.getTime() + refreshTtlForScope(scope) * 1000,
  ).toISOString();
  const deviceLabel = label?.trim() || "desktop";
  await createOwnerSession(db, {
    id: crypto.randomUUID(),
    tokenHash: refreshHash,
    family: crypto.randomUUID(),
    label: sessionLabelForScope(scope, deviceLabel),
    expiresAt,
  });
  return refreshToken;
}

/**
 * Mail access + mail refresh + console refresh for a proven owner (Cloudflare
 * OAuth sign-in or a Studio key). Callers prove ownership first.
 */
export async function issueOwnerLogin(
  env: Env,
  label: string | null,
): Promise<OwnerLoginTokens | { error: string; status: 503 }> {
  const db = createAppDb(env.RELAYBASE_DB);
  if (!db) return { error: "Database not configured", status: 503 };
  const pepperOrErr = requirePepper(env);
  if (typeof pepperOrErr !== "string") return { error: pepperOrErr.error, status: 503 };
  const mailRefreshToken = await createScopedRefreshSession(db, "mail", label);
  const consoleRefreshToken = await createScopedRefreshSession(db, "console", label);
  const { accessToken: mailAccessToken, expiresIn: mailExpiresIn } =
    await mintScopedAccess(pepperOrErr, "mail");
  return { mailAccessToken, mailRefreshToken, consoleRefreshToken, mailExpiresIn };
}

/** A mail session for the owner's iPhone (one-time code, src/lib/auth/phone-codes.ts). No console access. */
export async function issuePhoneSession(
  env: Env,
  phone: string,
): Promise<{ accessToken: string; refreshToken: string; expiresIn: number } | { error: string; status: 503 }> {
  const db = createAppDb(env.RELAYBASE_DB);
  if (!db) return { error: "Database not configured", status: 503 };
  const pepper = requirePepper(env);
  if (typeof pepper !== "string") return { error: pepper.error, status: 503 };
  const refreshToken = await createScopedRefreshSession(db, "mail", phone);
  return { refreshToken, ...(await mintScopedAccess(pepper, "mail")) };
}

/** How long a rotated refresh token still works (parallel renewals from one page). */
const REFRESH_REUSE_GRACE_MS = 30_000;

// ─── refresh ──────────────────────────────────────────────────────────────

export async function refreshOwner(
  env: Env,
  refreshToken: string,
  scope: OwnerScope,
): Promise<{ result: OwnerRefreshResult } | AuthError> {
  const db = createAppDb(env.RELAYBASE_DB);
  if (!db) return { error: "Database not configured", status: 503 };
  const pepperOrErr = requirePepper(env);
  if (typeof pepperOrErr !== "string") return pepperOrErr;
  const pepper = pepperOrErr;

  const hash = await sha256Hex(refreshToken.trim());
  const session = await findOwnerSessionByHash(db, hash);
  if (!session) {
    return { error: "Unauthorized", status: 401 };
  }
  const sessionScope = scopeFromSessionLabel(session.label);
  if (sessionScope !== null && sessionScope !== scope) {
    return { error: "Unauthorized", status: 401 };
  }
  if (Date.parse(session.expiresAt) <= Date.now()) {
    await deleteOwnerSession(db, session.id);
    return { error: "Unauthorized", status: 401 };
  }

  // Rotate, but leave the old token usable for a few seconds: a page fires several requests at
  // once, and each one renews with the same refresh token. Deleting it at once refused all but
  // the first and signed the owner out.
  const graceEnd = new Date(Date.now() + REFRESH_REUSE_GRACE_MS).toISOString();
  if (session.expiresAt > graceEnd) await expireOwnerSessionAt(db, session.id, graceEnd);

  // Owner configured = this Worker knows its Cloudflare account.
  if (!(await ownerAccountId(env))) {
    return { error: "Unauthorized", status: 401 };
  }

  const newRefresh = generateRefreshToken();
  const newHash = await sha256Hex(newRefresh);
  const now = new Date();
  const expiresAt = new Date(
    now.getTime() + refreshTtlForScope(scope) * 1000,
  ).toISOString();
  const label =
    sessionScope !== null
      ? session.label
      : sessionLabelForScope(scope, session.label ?? "desktop");
  await createOwnerSession(db, {
    id: crypto.randomUUID(),
    tokenHash: newHash,
    family: session.family,
    label,
    expiresAt,
  });

  const { accessToken, expiresIn } = await mintScopedAccess(pepper, scope);

  return {
    result: {
      accessToken,
      refreshToken: newRefresh,
      expiresIn,
      scope,
    },
  };
}

/** Revoke the family that owns a refresh token (reuse / explicit revoke). */
export async function revokeOwnerFamilyByRefresh(
  env: Env,
  refreshToken: string,
): Promise<void> {
  const db = createAppDb(env.RELAYBASE_DB);
  if (!db) return;
  const hash = await sha256Hex(refreshToken.trim());
  const session = await findOwnerSessionByHash(db, hash);
  if (session) await deleteOwnerSessionsByFamily(db, session.family);
}

// ─── logout ───────────────────────────────────────────────────────────────

export async function logoutOwner(env: Env, refreshToken: string): Promise<void> {
  const db = createAppDb(env.RELAYBASE_DB);
  if (!db) return;
  const hash = await sha256Hex(refreshToken.trim());
  await deleteOwnerSessionByHash(db, hash);
}
