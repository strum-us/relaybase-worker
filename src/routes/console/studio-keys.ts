import { Hono } from "hono";
import type { Env } from "../../env";
import { requireConsoleSession } from "../../lib/auth/auth";
import { issueOwnerLogin } from "../../lib/auth/owner-auth";
import { ownerAccountId } from "../../lib/auth/owner-account";
import {
  createStudioKey,
  listStudioKeys,
  revokeStudioKey,
  useStudioKey,
} from "../../lib/auth/studio-keys";

/**
 * Studio keys (src/lib/auth/studio-keys.ts). Mounted at `/console`:
 *   POST   /console/studio-keys       console session → 201 { ok, id, prefix, studioKey }
 *   GET    /console/studio-keys       console session → { ok, keys }
 *   DELETE /console/studio-keys/:id   console session → { ok }
 *   POST   /console/studio-login      public, { studioKey, label? } → OwnerLoginResult
 */
const consoleStudioKeys = new Hono<{ Bindings: Env }>();

function labelFrom(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, 80) : null;
}

consoleStudioKeys.post("/studio-keys", async (c) => {
  const denied = await requireConsoleSession(c);
  if (denied) return denied;
  const db = c.env.RELAYBASE_DB;
  if (!db) return c.json({ error: "Database not configured" }, 503);
  let body: { label?: unknown } = {};
  try {
    body = await c.req.json();
  } catch {
    /* empty body is fine */
  }
  const created = await createStudioKey(db, labelFrom(body.label));
  return c.json({ ok: true, ...created }, 201);
});

consoleStudioKeys.get("/studio-keys", async (c) => {
  const denied = await requireConsoleSession(c);
  if (denied) return denied;
  const db = c.env.RELAYBASE_DB;
  if (!db) return c.json({ error: "Database not configured" }, 503);
  return c.json({ ok: true, keys: await listStudioKeys(db) });
});

consoleStudioKeys.delete("/studio-keys/:id", async (c) => {
  const denied = await requireConsoleSession(c);
  if (denied) return denied;
  const db = c.env.RELAYBASE_DB;
  if (!db) return c.json({ error: "Database not configured" }, 503);
  if (!(await revokeStudioKey(db, c.req.param("id")))) {
    return c.json({ error: "Studio key not found" }, 404);
  }
  return c.json({ ok: true });
});

consoleStudioKeys.post("/studio-login", async (c) => {
  let body: { studioKey?: unknown; label?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON", code: "invalid_request" }, 400);
  }
  const db = c.env.RELAYBASE_DB;
  if (!db) return c.json({ error: "Database not configured" }, 503);
  const studioKey = typeof body.studioKey === "string" ? body.studioKey : "";
  let keyId: string | null = null;
  try {
    keyId = await useStudioKey(db, studioKey);
  } catch {
    // studio_keys missing: this Worker has not run migration 0002 yet.
    keyId = null;
  }
  if (!keyId) {
    return c.json({ error: "This Studio key is not valid on this Worker.", code: "invalid_studio_key" }, 401);
  }
  const issued = await issueOwnerLogin(c.env, labelFrom(body.label) ?? "studio");
  if ("error" in issued) return c.json({ error: issued.error }, issued.status);
  return c.json({ ok: true, ...issued, cfAccountId: await ownerAccountId(c.env) });
});

export { consoleStudioKeys };
