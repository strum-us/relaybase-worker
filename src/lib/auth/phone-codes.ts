import { sha256Hex } from "./crypto.ts";
import { generateRefreshToken } from "./owner-tokens.ts";

/**
 * One-time codes that sign the owner's iPhone in without a password (D1 `phone_codes`, migration 0004).
 * A signed-in browser makes one and shows it as a QR code; the phone trades it for its own mail session.
 * Only the hash is kept. Raw D1 so it runs under `node --test`.
 */

export const PHONE_CODE_TTL_MS = 5 * 60 * 1000;
/** Kept a little longer so the browser can still read how it ended. */
const KEEP_MS = 60 * 60 * 1000;

export type PhoneCodeStatus = "waiting" | "used" | "expired";

export async function createPhoneCode(
  db: D1Database,
  now = Date.now(),
): Promise<{ id: string; code: string; expiresAt: string }> {
  const id = crypto.randomUUID();
  const code = generateRefreshToken();
  const expiresAt = new Date(now + PHONE_CODE_TTL_MS).toISOString();
  await db.batch([
    db.prepare("DELETE FROM phone_codes WHERE expires_at < ?").bind(new Date(now - KEEP_MS).toISOString()),
    db.prepare("INSERT INTO phone_codes (id, code_hash, expires_at) VALUES (?, ?, ?)").bind(id, await sha256Hex(code), expiresAt),
  ]);
  return { id, code, expiresAt };
}

/** True for the first phone that brings a live code; one statement, so two phones cannot both win. */
export async function usePhoneCode(db: D1Database, code: string, phone: string, now = Date.now()): Promise<boolean> {
  const at = new Date(now).toISOString();
  const row = await db
    .prepare("UPDATE phone_codes SET used_at = ?, phone = ? WHERE code_hash = ? AND used_at IS NULL AND expires_at > ? RETURNING id")
    .bind(at, phone, await sha256Hex(code), at)
    .first();
  return row !== null;
}

export async function phoneCodeStatus(
  db: D1Database,
  id: string,
  now = Date.now(),
): Promise<{ status: PhoneCodeStatus; phone: string | null }> {
  const row = await db
    .prepare("SELECT expires_at AS expiresAt, used_at AS usedAt, phone FROM phone_codes WHERE id = ?")
    .bind(id)
    .first<{ expiresAt: string; usedAt: string | null; phone: string | null }>();
  if (row?.usedAt) return { status: "used", phone: row.phone };
  return { status: row && Date.parse(row.expiresAt) > now ? "waiting" : "expired", phone: null };
}

/** The browser closed the code: a photo of it is worth nothing from here on. */
export async function cancelPhoneCode(db: D1Database, id: string): Promise<void> {
  await db.prepare("DELETE FROM phone_codes WHERE id = ? AND used_at IS NULL").bind(id).run();
}
