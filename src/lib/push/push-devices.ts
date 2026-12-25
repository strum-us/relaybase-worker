/**
 * Phones that ring for new mail (D1 `push_devices`, migration 0003). Raw D1 so
 * it runs under `node --test`.
 */

/** The only relays this Worker posts to: a phone cannot point it elsewhere. */
export const PUSH_RELAYS = [
  "https://push.relaybase.email",
  "https://push-staging.relaybase.email",
] as const;

/** A phone registers on every launch. One not seen for this long is skipped. */
export const PUSH_DEVICE_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const MAX_DEVICES_PER_IDENTITY = 20;
const MAX_MUTED = 200;

export type PushDevice = {
  id: string;
  identityKey: string;
  email: string | null;
  deviceId: string;
  platform: string;
  name: string | null;
  relay: string;
  handle: string;
  encKey: string;
  muted: string[];
  createdAt: string;
  seenAt: string;
  lastPushAt: string | null;
  lastError: string | null;
};

export type PushDeviceInput = {
  platform: string;
  name: string | null;
  relay: string;
  handle: string;
  encKey: string;
  muted: string[];
};

/** What the API returns: never the handle or the key. */
export type PushDeviceView = Pick<
  PushDevice,
  "deviceId" | "platform" | "name" | "muted" | "createdAt" | "seenAt" | "lastPushAt" | "lastError"
>;

type Row = Omit<PushDevice, "muted"> & { mutedJson: string };

const COLUMNS = `id, identity_key AS identityKey, email, device_id AS deviceId, platform, name, relay,
  handle, enc_key AS encKey, muted_json AS mutedJson, created_at AS createdAt, seen_at AS seenAt,
  last_push_at AS lastPushAt, last_error AS lastError`;

function parseMuted(json: string): string[] {
  try {
    const value = JSON.parse(json) as unknown;
    return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

function fromRow({ mutedJson, ...row }: Row): PushDevice {
  return { ...row, muted: parseMuted(mutedJson) };
}

export function pushDeviceView(device: PushDevice): PushDeviceView {
  const { deviceId, platform, name, muted, createdAt, seenAt, lastPushAt, lastError } = device;
  return { deviceId, platform, name, muted, createdAt, seenAt, lastPushAt, lastError };
}

export function isPushDeviceId(value: string): boolean {
  return /^[A-Za-z0-9-]{8,64}$/.test(value);
}

/** Validate a registration body. Returns the clean input, or what is wrong with it. */
export function parsePushDeviceInput(body: unknown): PushDeviceInput | { error: string } {
  if (!body || typeof body !== "object") return { error: "Invalid JSON body" };
  const raw = body as Record<string, unknown>;
  if (raw.platform !== "ios") return { error: "platform must be ios" };
  const relay = typeof raw.relay === "string" ? raw.relay.replace(/\/+$/, "") : "";
  if (!(PUSH_RELAYS as readonly string[]).includes(relay)) {
    return { error: "relay is not a Relaybase push relay" };
  }
  const handle = typeof raw.handle === "string" ? raw.handle : "";
  if (!/^[A-Za-z0-9_-]{20,1024}$/.test(handle)) return { error: "handle is not valid" };
  const encKey = typeof raw.key === "string" ? raw.key : "";
  // 32 bytes as base64url without padding.
  if (!/^[A-Za-z0-9_-]{43}$/.test(encKey)) return { error: "key must be 32 bytes, base64url" };
  const name = typeof raw.name === "string" ? raw.name.trim().slice(0, 80) || null : null;
  const muted = Array.isArray(raw.muted)
    ? [
        ...new Set(
          raw.muted
            .filter((v): v is string => typeof v === "string")
            .map((v) => v.trim().toLowerCase())
            .filter((v) => v.includes("@") && v.length <= 320),
        ),
      ].slice(0, MAX_MUTED)
    : [];
  return { platform: "ios", name, relay, handle, encKey, muted };
}

export async function savePushDevice(
  db: D1Database,
  identity: { identityKey: string; email: string | null },
  deviceId: string,
  input: PushDeviceInput,
): Promise<PushDevice> {
  const now = new Date().toISOString();
  const id = `${identity.identityKey}:${deviceId}`;
  await db
    .prepare(
      `INSERT INTO push_devices
         (id, identity_key, email, device_id, platform, name, relay, handle, enc_key, muted_json, created_at, seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         platform = excluded.platform, name = excluded.name, relay = excluded.relay,
         handle = excluded.handle, enc_key = excluded.enc_key, muted_json = excluded.muted_json,
         seen_at = excluded.seen_at, last_error = NULL`,
    )
    .bind(
      id,
      identity.identityKey,
      identity.email,
      deviceId,
      input.platform,
      input.name,
      input.relay,
      input.handle,
      input.encKey,
      JSON.stringify(input.muted),
      now,
      now,
    )
    .run();
  // Keep the newest few: a reinstalled app makes a new device id each time.
  await db
    .prepare(
      `DELETE FROM push_devices WHERE identity_key = ? AND id NOT IN (
         SELECT id FROM push_devices WHERE identity_key = ? ORDER BY seen_at DESC, id LIMIT ?)`,
    )
    .bind(identity.identityKey, identity.identityKey, MAX_DEVICES_PER_IDENTITY)
    .run();
  return (await getPushDevice(db, identity.identityKey, deviceId))!;
}

export async function getPushDevice(
  db: D1Database,
  identityKey: string,
  deviceId: string,
): Promise<PushDevice | null> {
  const row = await db
    .prepare(`SELECT ${COLUMNS} FROM push_devices WHERE id = ?`)
    .bind(`${identityKey}:${deviceId}`)
    .first<Row>();
  return row ? fromRow(row) : null;
}

export async function listPushDevices(db: D1Database, identityKey: string): Promise<PushDevice[]> {
  const rows = await db
    .prepare(`SELECT ${COLUMNS} FROM push_devices WHERE identity_key = ? ORDER BY seen_at DESC`)
    .bind(identityKey)
    .all<Row>();
  return (rows.results ?? []).map(fromRow);
}

/** Every phone seen recently enough to ring. */
export async function listLivePushDevices(db: D1Database, now = Date.now()): Promise<PushDevice[]> {
  const rows = await db
    .prepare(`SELECT ${COLUMNS} FROM push_devices WHERE seen_at > ?`)
    .bind(new Date(now - PUSH_DEVICE_TTL_MS).toISOString())
    .all<Row>();
  return (rows.results ?? []).map(fromRow);
}

export async function deletePushDevice(
  db: D1Database,
  identityKey: string,
  deviceId: string,
): Promise<void> {
  await db.prepare("DELETE FROM push_devices WHERE id = ?").bind(`${identityKey}:${deviceId}`).run();
}

/** A teammate's password changed or was cleared: their phones are signed out, so they stop ringing. */
export async function deleteTeammatePushDevices(
  db: D1Database | undefined,
  email: string,
): Promise<void> {
  if (!db) return;
  try {
    await db
      .prepare("DELETE FROM push_devices WHERE identity_key = ?")
      .bind(`team:${email.trim().toLowerCase()}`)
      .run();
  } catch (error) {
    // A database not migrated yet has no phones to sign out.
    console.error("Failed to remove a teammate's phones", error);
  }
}

export async function recordPushResult(
  db: D1Database,
  device: PushDevice,
  result: PushResult,
): Promise<void> {
  // `handle = ?`: a phone that registered again meanwhile keeps its new row.
  if (result.kind === "gone") {
    await db
      .prepare("DELETE FROM push_devices WHERE id = ? AND handle = ?")
      .bind(device.id, device.handle)
      .run();
    return;
  }
  if (result.kind === "failed") {
    await db
      .prepare("UPDATE push_devices SET last_error = ? WHERE id = ? AND handle = ?")
      .bind(result.error.slice(0, 200), device.id, device.handle)
      .run();
    return;
  }
  await db
    .prepare(
      "UPDATE push_devices SET last_push_at = ?, last_error = NULL, handle = ? WHERE id = ? AND handle = ?",
    )
    .bind(new Date().toISOString(), result.handle ?? device.handle, device.id, device.handle)
    .run();
}

export type PushResult =
  | { kind: "sent"; handle?: string }
  | { kind: "gone" }
  | { kind: "failed"; error: string };
