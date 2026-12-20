import { sha256Hex } from "./crypto.ts";

/**
 * Studio keys: the owner (console session) issues one per Relaybase Studio
 * account; Studio trades it for an owner session at `POST /console/studio-login`.
 * Only sha256(key) is stored (D1 `studio_keys`, migration 0002); the key is
 * shown once. Revoking sets `revoked_at`. Raw D1 so it runs under `node --test`.
 */

export const STUDIO_KEY_PREFIX = "rb_studio_";
const DISPLAY_CHARS = 8;

export type StudioKeySummary = {
  id: string;
  prefix: string;
  label: string | null;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
};

function base64Url(bytes: Uint8Array): string {
  const bin = Array.from(bytes, (b) => String.fromCharCode(b)).join("");
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function generateStudioKey(): string {
  return `${STUDIO_KEY_PREFIX}${base64Url(crypto.getRandomValues(new Uint8Array(32)))}`;
}

export function studioKeyPrefix(key: string): string {
  return `${STUDIO_KEY_PREFIX}${key.slice(STUDIO_KEY_PREFIX.length, STUDIO_KEY_PREFIX.length + DISPLAY_CHARS)}`;
}

export function isStudioKeyFormat(key: string): boolean {
  return key.startsWith(STUDIO_KEY_PREFIX) && /^[A-Za-z0-9_-]{40,}$/.test(key.slice(STUDIO_KEY_PREFIX.length));
}

export async function createStudioKey(
  db: D1Database,
  label: string | null,
): Promise<{ id: string; prefix: string; studioKey: string }> {
  const studioKey = generateStudioKey();
  const id = crypto.randomUUID();
  const prefix = studioKeyPrefix(studioKey);
  await db
    .prepare("INSERT INTO studio_keys (id, key_hash, prefix, label, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(id, await sha256Hex(studioKey), prefix, label, new Date().toISOString())
    .run();
  return { id, prefix, studioKey };
}

export async function listStudioKeys(db: D1Database): Promise<StudioKeySummary[]> {
  const rows = await db
    .prepare(
      `SELECT id, prefix, label, created_at AS createdAt, last_used_at AS lastUsedAt, revoked_at AS revokedAt
       FROM studio_keys ORDER BY created_at DESC`,
    )
    .all<StudioKeySummary>();
  return rows.results ?? [];
}

/** True when a live key was revoked now or earlier; false when the id is unknown. */
export async function revokeStudioKey(db: D1Database, id: string): Promise<boolean> {
  const row = await db.prepare("SELECT id FROM studio_keys WHERE id = ?").bind(id).first<{ id: string }>();
  if (!row) return false;
  await db
    .prepare("UPDATE studio_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
    .bind(new Date().toISOString(), id)
    .run();
  return true;
}

/** The key's id when it is known and not revoked (and stamps `last_used_at`), else null. */
export async function useStudioKey(db: D1Database, studioKey: string): Promise<string | null> {
  const key = studioKey.trim();
  if (!isStudioKeyFormat(key)) return null;
  const row = await db
    .prepare("SELECT id FROM studio_keys WHERE key_hash = ? AND revoked_at IS NULL")
    .bind(await sha256Hex(key))
    .first<{ id: string }>();
  if (!row) return null;
  await db
    .prepare("UPDATE studio_keys SET last_used_at = ? WHERE id = ?")
    .bind(new Date().toISOString(), row.id)
    .run();
  return row.id;
}
