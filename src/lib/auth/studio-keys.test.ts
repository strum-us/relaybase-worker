// @ts-ignore node:test types are not bundled under @cloudflare/workers-types
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  createStudioKey,
  isStudioKeyFormat,
  listStudioKeys,
  revokeStudioKey,
  useStudioKey,
} from "./studio-keys.ts";
import { sqliteD1 } from "./sqlite-d1.test.ts";

const MIGRATION_FILE = new URL("../../../db/app/migrations/0002_complete_boomerang.sql", import.meta.url);
const MIGRATIONS_SRC = readFileSync(new URL("../../../db/migrations.ts", import.meta.url), "utf8");
const MIGRATION_SQL = readFileSync(MIGRATION_FILE, "utf8").replace(/--> statement-breakpoint/g, ";");

describe("studio_keys migration", () => {
  it("is embedded in db/migrations.ts so init-db and self-update apply it", () => {
    assert.match(MIGRATIONS_SRC, /name: "0002_complete_boomerang", sql: APP_0002/);
    assert.match(MIGRATIONS_SRC, /CREATE TABLE \\`studio_keys\\`/);
  });
});

describe("studio keys", () => {
  it("issues a shown-once key, signs in with it, and stops after revoke", async () => {
    const db = sqliteD1(MIGRATION_SQL);
    const created = await createStudioKey(db, "Studio");
    assert.ok(created.studioKey.startsWith("rb_studio_"));
    assert.ok(isStudioKeyFormat(created.studioKey));
    assert.ok(created.studioKey.startsWith(created.prefix));

    const stored = await db.prepare("SELECT key_hash AS h FROM studio_keys").first<{ h: string }>();
    assert.notEqual(stored?.h, created.studioKey);

    assert.equal(await useStudioKey(db, created.studioKey), created.id);
    let [row] = await listStudioKeys(db);
    assert.equal(row.id, created.id);
    assert.equal(row.label, "Studio");
    assert.ok(row.lastUsedAt);
    assert.equal(row.revokedAt, null);
    assert.equal("keyHash" in row || "key_hash" in row, false);

    assert.equal(await useStudioKey(db, "rb_studio_" + "x".repeat(43)), null);
    assert.equal(await useStudioKey(db, "rb_pass_whatever"), null);

    assert.equal(await revokeStudioKey(db, created.id), true);
    assert.equal(await revokeStudioKey(db, "missing"), false);
    assert.equal(await useStudioKey(db, created.studioKey), null);
    [row] = await listStudioKeys(db);
    assert.ok(row.revokedAt);
  });
});
