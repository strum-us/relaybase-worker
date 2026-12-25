import type { InboundEmailMeta } from "../mail/mailbox-store";
import { sha256Hex } from "../auth/crypto.ts";
import { listLivePushDevices, recordPushResult, type PushDevice } from "./push-devices.ts";
import { clip, sendPush, type PushContent } from "./push-relay.ts";

/** Ring the phones of everyone a new inbound message is for. */

type Mail = Pick<
  InboundEmailMeta,
  | "id"
  | "domain"
  | "fromEmail"
  | "fromName"
  | "toEmail"
  | "toEmails"
  | "ccEmails"
  | "subject"
  | "bodyPreview"
  | "messageId"
  | "references"
  | "inReplyTo"
>;

export type PushDatabases = { app: D1Database | undefined; mail: D1Database | undefined };

type AddressRow = { email: string; inboundEnabled: number; mobileEnabled: number };

/** D1 binds at most 100 parameters; past this an owner's badge counts the whole mailbox. */
const MAX_BADGE_ADDRESSES = 80;

/** Envelope recipient first, then To and Cc: the first match is the address the notification names. */
export function mailRecipients(mail: Pick<Mail, "toEmail" | "toEmails" | "ccEmails">): string[] {
  return [
    ...new Set(
      [mail.toEmail, ...(mail.toEmails ?? []), ...(mail.ccEmails ?? [])]
        .map((address) => address?.trim().toLowerCase())
        .filter(Boolean),
    ),
  ];
}

/**
 * The address a phone rings for, or null when it stays quiet. `addresses` are
 * the ones that phone's user reads.
 */
export function pushAccountFor(
  device: Pick<PushDevice, "muted">,
  addresses: ReadonlySet<string>,
  mail: Pick<Mail, "toEmail" | "toEmails" | "ccEmails" | "fromEmail">,
): string | null {
  const muted = new Set(device.muted);
  const from = mail.fromEmail.trim().toLowerCase();
  for (const address of mailRecipients(mail)) {
    // Mail to yourself does not ring your own phone.
    if (address !== from && addresses.has(address) && !muted.has(address)) return address;
  }
  return null;
}

/** Same conversation → same key: the first Message-ID of the References chain. */
export function threadRoot(mail: Pick<Mail, "id" | "messageId" | "references" | "inReplyTo">): string {
  const first = (value: string | null) => value?.match(/<[^<>\s]+>/)?.[0] ?? null;
  return first(mail.references) ?? first(mail.inReplyTo) ?? mail.messageId?.trim() ?? mail.id;
}

async function unreadCount(db: D1Database | undefined, addresses: string[]): Promise<number | undefined> {
  if (!db || addresses.length === 0) return undefined;
  try {
    const some = addresses.length <= MAX_BADGE_ADDRESSES;
    const where = some
      ? ` AND (${addresses.map(() => "instr(',' || recipients || ',', ?) > 0").join(" OR ")})`
      : "";
    const row = await db
      .prepare(`SELECT COUNT(*) AS n FROM mailbox_messages WHERE kind = 'inbound' AND read_at IS NULL${where}`)
      .bind(...(some ? addresses.map((address) => `,${address},`) : []))
      .first<{ n: number }>();
    return Number(row?.n ?? 0);
  } catch (error) {
    console.error("Unread count for push failed", error);
    return undefined;
  }
}

async function ownerEnabledAddresses(db: D1Database, all: AddressRow[]): Promise<Set<string>> {
  const known = all.map((row) => row.email);
  const row = await db
    .prepare("SELECT value_json AS v FROM account_state WHERE id = 'owner:ui:enabled-accounts.json'")
    .first<{ v: string }>();
  try {
    const emails = (JSON.parse(row?.v ?? "null") as { emails?: unknown } | null)?.emails;
    if (Array.isArray(emails) && emails.length > 0) {
      const enabled = new Set(emails.filter((e): e is string => typeof e === "string").map((e) => e.toLowerCase()));
      return new Set(known.filter((email) => enabled.has(email)));
    }
  } catch {
    // Unreadable setting: treat it as unset.
  }
  return new Set(known);
}

export function mailPushContent(
  mail: Mail,
  account: string,
  thread: string,
  badge: number | undefined,
): PushContent {
  const subject = clip(mail.subject || "(no subject)", 120);
  return {
    v: 1,
    type: "mail",
    title: clip(mail.fromName || mail.fromEmail, 60),
    subtitle: subject,
    body: clip(mail.bodyPreview, 160),
    ...(badge === undefined ? {} : { badge }),
    id: mail.id,
    domain: mail.domain,
    account,
    from: clip(mail.fromEmail, 120),
    thread,
  };
}

/** Never throws: a failed push must not affect the stored mail. */
export async function pushInboundMail(
  dbs: PushDatabases,
  mail: Mail,
  fetcher: typeof fetch = fetch,
): Promise<void> {
  const db = dbs.app;
  if (!db) return;
  try {
    const devices = await listLivePushDevices(db);
    if (devices.length === 0) return;

    const addresses =
      (
        await db
          .prepare(
            "SELECT lower(email) AS email, inbound_enabled AS inboundEnabled, mobile_enabled AS mobileEnabled FROM addresses",
          )
          .all<AddressRow>()
      ).results ?? [];
    const mobileOn = new Set(addresses.filter((row) => row.mobileEnabled !== 0).map((row) => row.email));

    const readers = new Map<string, Set<string>>();
    for (const device of devices) {
      if (readers.has(device.identityKey)) continue;
      readers.set(
        device.identityKey,
        device.email === null
          ? await ownerEnabledAddresses(db, addresses)
          : new Set(mobileOn.has(device.email) ? [device.email] : []),
      );
    }

    const thread = (await sha256Hex(threadRoot(mail))).slice(0, 32);
    // The same message to addresses on two domains is stored twice; Apple shows it once.
    const collapseId = (await sha256Hex(mail.messageId?.trim() || mail.id)).slice(0, 40);
    const badges = new Map<string, Promise<number | undefined>>();

    await Promise.all(
      devices.map(async (device) => {
        const reads = readers.get(device.identityKey)!;
        const account = pushAccountFor(device, reads, mail);
        if (!account) return;
        if (!badges.has(device.identityKey)) {
          badges.set(device.identityKey, unreadCount(dbs.mail, [...reads]));
        }
        const content = mailPushContent(mail, account, thread, await badges.get(device.identityKey));
        const result = await sendPush(device, content, { collapseId }, fetcher);
        if (result.kind === "failed") console.error("Push failed", result.error);
        await recordPushResult(db, device, result);
      }),
    );
  } catch (error) {
    console.error("Failed to push inbound mail", error);
  }
}
