import { Hono } from "hono";
import type { Env } from "../../env";
import { requireMailSession } from "../../lib/auth/auth";
import { cancelPhoneCode, createPhoneCode, phoneCodeStatus } from "../../lib/auth/phone-codes";

/** Owner only. The phone's half is POST /console/phone-login. */
const mailPhoneCodes = new Hono<{ Bindings: Env }>();

mailPhoneCodes.use("*", async (c, next) => {
  const denied = await requireMailSession(c);
  if (denied) return denied;
  if (!c.env.RELAYBASE_DB) return c.json({ error: "Database not configured" }, 503);
  c.header("Cache-Control", "no-store");
  await next();
});

/** POST /mail/phone-codes → { id, code, expiresAt }. The code is readable only here. */
mailPhoneCodes.post("/", async (c) => c.json(await createPhoneCode(c.env.RELAYBASE_DB!)));

/** GET /mail/phone-codes/:id → { status: waiting | used | expired, phone } */
mailPhoneCodes.get("/:id", async (c) => c.json(await phoneCodeStatus(c.env.RELAYBASE_DB!, c.req.param("id"))));

mailPhoneCodes.delete("/:id", async (c) => {
  await cancelPhoneCode(c.env.RELAYBASE_DB!, c.req.param("id"));
  return c.json({ ok: true });
});

export { mailPhoneCodes };
