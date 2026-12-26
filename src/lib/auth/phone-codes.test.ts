// @ts-ignore node:test types are not bundled under @cloudflare/workers-types
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { sqliteD1 } from "./sqlite-d1.test.ts";
import { cancelPhoneCode, createPhoneCode, PHONE_CODE_TTL_MS, phoneCodeStatus, usePhoneCode } from "./phone-codes.ts";

const MIGRATION = readFileSync(new URL("../../../db/app/migrations/0004_phone_codes.sql", import.meta.url), "utf8");
const EMBEDDED = readFileSync(new URL("../../../db/migrations.ts", import.meta.url), "utf8");
const database = () => sqliteD1(MIGRATION.replace(/--> statement-breakpoint/g, ";"));
const T = Date.parse("2026-12-26T00:00:00Z");

describe("phone sign-in codes", () => {
  it("ships its migration to installed Workers", () => {
    assert.ok(EMBEDDED.includes(MIGRATION.trim().replaceAll("`", "\\`")));
    assert.match(EMBEDDED, /name: "0004_phone_codes", sql: APP_0004/);
  });

  it("signs in one phone, once", async () => {
    const db = database();
    const { id, code } = await createPhoneCode(db, T);
    assert.deepEqual(await phoneCodeStatus(db, id, T), { status: "waiting", phone: null });
    const both = await Promise.all([usePhoneCode(db, code, "iPhone", T), usePhoneCode(db, code, "Other", T)]);
    // Either may win (the code is hashed first); never both, and the name kept is the winner's.
    assert.equal(both.filter(Boolean).length, 1);
    assert.deepEqual(await phoneCodeStatus(db, id, T + PHONE_CODE_TTL_MS * 2), { status: "used", phone: both[0] ? "iPhone" : "Other" });
    assert.equal(await usePhoneCode(db, code, "Third", T), false);
  });

  it("refuses expired, cancelled and unknown codes", async () => {
    const db = database();
    const old = await createPhoneCode(db, T);
    assert.equal(await usePhoneCode(db, old.code, "iPhone", T + PHONE_CODE_TTL_MS), false);
    assert.equal((await phoneCodeStatus(db, old.id, T + PHONE_CODE_TTL_MS)).status, "expired");
    const closed = await createPhoneCode(db, T);
    await cancelPhoneCode(db, closed.id);
    assert.equal(await usePhoneCode(db, closed.code, "iPhone", T), false);
    assert.equal(await usePhoneCode(db, "", "iPhone", T), false);
    assert.equal(await usePhoneCode(db, closed.id, "iPhone", T), false);
  });

  it("keeps the hash, not the code", async () => {
    const db = database();
    const { code } = await createPhoneCode(db, T);
    const row = await db.prepare("SELECT code_hash FROM phone_codes").first<{ code_hash: string }>();
    assert.match(row!.code_hash, /^[0-9a-f]{64}$/);
    assert.notEqual(row!.code_hash, code);
  });
});
