// @ts-ignore node:test types are not bundled under @cloudflare/workers-types
import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { sqliteD1 } from "../auth/sqlite-d1.test.ts";
import {
  deleteTeammatePushDevices,
  listPushDevices,
  parsePushDeviceInput,
  pushDeviceView,
  savePushDevice,
  type PushDeviceInput,
} from "./push-devices.ts";
import { pushInboundMail, threadRoot } from "./push-inbound.ts";
import { base64Url, clip, fromBase64Url, sendPush, type PushContent } from "./push-relay.ts";

const MIGRATION = readFileSync(new URL("../../../db/app/migrations/0003_push_devices.sql", import.meta.url), "utf8");
const EMBEDDED = readFileSync(new URL("../../../db/migrations.ts", import.meta.url), "utf8");
const APP_SQL = `${MIGRATION.replace(/--> statement-breakpoint/g, ";")};
  CREATE TABLE addresses (email text, inbound_enabled integer, mobile_enabled integer);
  CREATE TABLE account_state (id text, value_json text);
  INSERT INTO addresses VALUES ('amy@acme.com', 1, 1), ('bob@acme.com', 1, 1), ('old@acme.com', 1, 0);`;
const MAIL_SQL = `CREATE TABLE mailbox_messages (kind text, recipients text, read_at text);
  INSERT INTO mailbox_messages VALUES
    ('inbound', 'amy@acme.com', NULL), ('inbound', 'amy@acme.com,bob@acme.com', NULL),
    ('inbound', 'amy@acme.com', '2026-01-01'), ('sent', 'amy@acme.com', NULL);`;

const KEY = base64Url(new Uint8Array(32).fill(7));
const input = (handle: string, muted: string[] = []): PushDeviceInput => ({
  platform: "ios",
  name: "iPhone",
  relay: "https://push.relaybase.email",
  handle: handle.padEnd(24, "0"),
  encKey: KEY,
  muted,
});
const OWNER = { identityKey: "owner", email: null };
const team = (email: string) => ({ identityKey: `team:${email}`, email });

async function open(payload: string): Promise<PushContent> {
  const bytes = fromBase64Url(payload);
  const key = await crypto.subtle.importKey("raw", fromBase64Url(KEY), "AES-GCM", false, ["decrypt"]);
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.slice(0, 12) }, key, bytes.slice(12));
  return JSON.parse(new TextDecoder().decode(plain));
}

type Sent = { url: string; handle: string; collapseId?: string; content: PushContent };
function relay(status = 200, reply: object = { ok: true }) {
  const sent: Sent[] = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    sent.push({ url, handle: body.handle, collapseId: body.collapseId, content: await open(body.payload) });
    return new Response(JSON.stringify(reply), { status });
  }) as unknown as typeof fetch;
  return { sent, fetcher };
}

const mail = {
  id: "m1",
  domain: "acme.com",
  fromEmail: "customer@example.com",
  fromName: "Customer",
  toEmail: "amy@acme.com",
  toEmails: ["Amy@acme.com"],
  ccEmails: [] as string[],
  subject: "Hello",
  bodyPreview: "First line",
  messageId: "<a@example.com>",
  references: null as string | null,
  inReplyTo: null as string | null,
};

describe("push_devices migration", () => {
  it("is embedded in db/migrations.ts so init-db and self-update apply it", () => {
    assert.match(EMBEDDED, /name: "0003_push_devices", sql: APP_0003/);
    assert.match(EMBEDDED, /CREATE TABLE \\`push_devices\\`/);
  });
});

describe("push device registration", () => {
  it("accepts only Relaybase relays and a 32-byte key", () => {
    const body = { platform: "ios", relay: "https://push.relaybase.email/", handle: "h".repeat(40), key: KEY, muted: ["A@b.co", "a@b.co", 3] };
    const ok = parsePushDeviceInput(body);
    assert.ok(!("error" in ok));
    assert.deepEqual(ok.muted, ["a@b.co"]);
    for (const bad of [
      null,
      { ...body, relay: "https://evil.example" },
      { ...body, relay: "https://push.relaybase.email.evil.example" },
      { ...body, key: "short" },
      { ...body, handle: "" },
      { ...body, platform: "web" },
    ]) {
      assert.ok("error" in parsePushDeviceInput(bad));
    }
  });

  it("replaces the same phone, hides its secrets, and goes when the teammate's password changes", async () => {
    const db = sqliteD1(APP_SQL);
    await savePushDevice(db, team("amy@acme.com"), "device-01", input("one"));
    await savePushDevice(db, team("amy@acme.com"), "device-01", input("two", ["x@y.z"]));
    const [device, ...rest] = await listPushDevices(db, "team:amy@acme.com");
    assert.equal(rest.length, 0);
    assert.ok(device.handle.startsWith("two"));
    const view = pushDeviceView(device);
    assert.equal("handle" in view || "encKey" in view, false);
    await deleteTeammatePushDevices(db, "Amy@acme.com");
    assert.equal((await listPushDevices(db, "team:amy@acme.com")).length, 0);
  });
});

describe("pushInboundMail", () => {
  let app: D1Database;
  let box: D1Database;
  beforeEach(() => {
    app = sqliteD1(APP_SQL);
    box = sqliteD1(MAIL_SQL);
  });
  const run = (message: typeof mail, fetcher: typeof fetch) => pushInboundMail({ app, mail: box }, message, fetcher);

  it("rings the owner and the addressed teammate only, with the content sealed", async () => {
    await savePushDevice(app, OWNER, "device-owner", input("owner"));
    await savePushDevice(app, team("amy@acme.com"), "device-amy", input("amy"));
    await savePushDevice(app, team("bob@acme.com"), "device-bob", input("bob"));
    const { sent, fetcher } = relay();
    await run(mail, fetcher);
    assert.deepEqual(sent.map((s) => s.handle.replace(/0+$/, "")).sort(), ["amy", "owner"]);
    const amy = sent.find((s) => s.handle.startsWith("amy"))!;
    assert.equal(amy.url, "https://push.relaybase.email/v1/push");
    assert.equal(amy.content.title, "Customer");
    assert.equal(amy.content.subtitle, "Hello");
    assert.equal(amy.content.account, "amy@acme.com");
    assert.equal(amy.content.badge, 2);
    assert.ok(amy.collapseId && !amy.collapseId.includes("example"));
    const [saved] = await listPushDevices(app, "team:amy@acme.com");
    assert.ok(saved.lastPushAt);
  });

  it("rings a Cc'd teammate", async () => {
    await savePushDevice(app, team("bob@acme.com"), "device-bob", input("bob"));
    const { sent, fetcher } = relay();
    await run({ ...mail, ccEmails: ["bob@acme.com"] }, fetcher);
    assert.equal(sent[0]?.content.account, "bob@acme.com");
    assert.equal(sent[0]?.content.badge, 1);
  });

  it("stays quiet for muted, switched-off and own mail", async () => {
    await savePushDevice(app, OWNER, "device-owner", input("owner", ["amy@acme.com"]));
    await savePushDevice(app, team("old@acme.com"), "device-old", input("old"));
    await savePushDevice(app, team("amy@acme.com"), "device-amy", input("amy"));
    const { sent, fetcher } = relay();
    await run({ ...mail, fromEmail: "amy@acme.com", ccEmails: ["old@acme.com"] }, fetcher);
    // The owner still reads old@; its teammate access is off.
    assert.deepEqual(sent.map((s) => [s.handle.replace(/0+$/, ""), s.content.account]), [["owner", "old@acme.com"]]);
  });

  it("follows the owner's enabled accounts", async () => {
    await app
      .prepare("INSERT INTO account_state VALUES ('owner:ui:enabled-accounts.json', ?)")
      .bind(JSON.stringify({ emails: ["Bob@acme.com"] }))
      .run();
    await savePushDevice(app, OWNER, "device-owner", input("owner"));
    const { sent, fetcher } = relay();
    await run(mail, fetcher);
    assert.equal(sent.length, 0);
    await run({ ...mail, toEmail: "bob@acme.com" }, fetcher);
    assert.equal(sent.length, 1);
  });

  it("skips phones not seen for 90 days", async () => {
    await savePushDevice(app, OWNER, "device-owner", input("owner"));
    await app.prepare("UPDATE push_devices SET seen_at = '2020-01-01T00:00:00.000Z'").run();
    const { sent, fetcher } = relay();
    await run(mail, fetcher);
    assert.equal(sent.length, 0);
  });

  it("drops a phone the relay says is gone, keeps one that failed, stores a new handle", async () => {
    await savePushDevice(app, OWNER, "device-owner", input("owner"));
    await run(mail, relay(503, { error: "Apple is down" }).fetcher);
    assert.equal((await listPushDevices(app, "owner"))[0].lastError, "Apple is down");
    await run(mail, relay(200, { ok: true, handle: "moved" }).fetcher);
    const [moved] = await listPushDevices(app, "owner");
    assert.equal(moved.handle, "moved");
    assert.equal(moved.lastError, null);
    await run(mail, relay(410, { error: "gone" }).fetcher);
    assert.equal((await listPushDevices(app, "owner")).length, 0);
  });

  it("never throws, even without its tables", async () => {
    await pushInboundMail({ app: sqliteD1(), mail: undefined }, mail, relay().fetcher);
    await pushInboundMail({ app: undefined, mail: undefined }, mail, relay().fetcher);
  });
});

describe("notification content", () => {
  it("keeps the longest Korean and emoji mail under Apple's 4 KB", async () => {
    const long = "가👩‍👩‍👧‍👦".repeat(400);
    let size = 0;
    const fetcher = (async (_url: string, init: RequestInit) => {
      size = JSON.parse(String(init.body)).payload.length;
      return new Response("{}");
    }) as unknown as typeof fetch;
    const app = sqliteD1(APP_SQL);
    await savePushDevice(app, OWNER, "device-owner", input("owner"));
    await pushInboundMail(
      { app, mail: undefined },
      { ...mail, fromName: long, subject: long, bodyPreview: long, fromEmail: `${"x".repeat(200)}@example.com` },
      fetcher,
    );
    assert.ok(size > 0 && size < 3700, `payload is ${size}`);
  });

  it("clips on whole characters", () => {
    assert.equal(clip("a  b\nc", 10), "a b c");
    assert.equal(clip("👍👍👍", 2), "👍…");
  });

  it("groups a conversation by its first Message-ID", () => {
    const root = "<a@example.com>";
    assert.equal(threadRoot(mail), root);
    assert.equal(threadRoot({ ...mail, messageId: "<c@x>", inReplyTo: "<b@x>", references: `${root} <b@x>` }), root);
    assert.equal(threadRoot({ ...mail, messageId: null }), "m1");
  });

  it("reports an unreachable relay instead of throwing", async () => {
    const down = (async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch;
    const result = await sendPush({ relay: "https://push.relaybase.email", handle: "h", encKey: KEY }, { v: 1, type: "test", title: "t", body: "b" }, {}, down);
    assert.deepEqual(result, { kind: "failed", error: "offline" });
  });
});
