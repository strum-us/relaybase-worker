import type { PushDevice, PushResult } from "./push-devices.ts";

/**
 * Seal a notification for one phone and hand it to the Relaybase push relay.
 *
 * Apple only accepts notifications signed with the app publisher's key, which
 * cannot live in a customer's Cloudflare account. So this Worker encrypts the
 * content with a key only the phone has, and the relay signs and forwards bytes
 * it cannot read.
 */

export type PushContent = {
  v: 1;
  type: "mail" | "test";
  title: string;
  subtitle?: string;
  body: string;
  /** Unread count to show on the app icon. */
  badge?: number;
  /** Opens the message when tapped. */
  id?: string;
  domain?: string;
  /** Address on this install the mail came to. */
  account?: string;
  from?: string;
  /** Groups a conversation's notifications. */
  thread?: string;
};

const RELAY_TIMEOUT_MS = 10_000;

export function base64Url(bytes: Uint8Array): string {
  let bin = "";
  for (const byte of bytes) bin += String.fromCharCode(byte);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromBase64Url(value: string): Uint8Array {
  const bin = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(bin, (char) => char.charCodeAt(0));
}

/** Cut to `max` characters without splitting an emoji. */
export function clip(text: string, max: number): string {
  const chars = [...text.replace(/\s+/g, " ").trim()];
  return chars.length <= max ? chars.join("") : `${chars.slice(0, max - 1).join("")}…`;
}

/** base64url(nonce[12] ‖ AES-256-GCM ciphertext ‖ tag[16]): CryptoKit's `AES.GCM.SealedBox(combined:)`. */
export async function sealPushContent(encKey: string, content: PushContent): Promise<string> {
  const key = await crypto.subtle.importKey("raw", fromBase64Url(encKey), "AES-GCM", false, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(JSON.stringify(content))),
  );
  const out = new Uint8Array(iv.length + sealed.length);
  out.set(iv);
  out.set(sealed, iv.length);
  return base64Url(out);
}

export async function sendPush(
  device: Pick<PushDevice, "relay" | "handle" | "encKey">,
  content: PushContent,
  options: { collapseId?: string } = {},
  fetcher: typeof fetch = fetch,
): Promise<PushResult> {
  try {
    const res = await fetcher(`${device.relay}/v1/push`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        handle: device.handle,
        payload: await sealPushContent(device.encKey, content),
        ...(options.collapseId ? { collapseId: options.collapseId } : {}),
      }),
      signal: AbortSignal.timeout(RELAY_TIMEOUT_MS),
    });
    const body = (await res.json().catch(() => ({}))) as { error?: string; handle?: string };
    if (res.ok) return { kind: "sent", ...(body.handle ? { handle: body.handle } : {}) };
    if (res.status === 410) return { kind: "gone" };
    return { kind: "failed", error: body.error || `Push relay answered ${res.status}` };
  } catch (error) {
    return { kind: "failed", error: error instanceof Error ? error.message : "Push relay unreachable" };
  }
}
