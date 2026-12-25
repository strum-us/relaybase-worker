import { Hono } from "hono";
import type { Env } from "../../env";
import { requireMailSession } from "../../lib/auth/auth";
import { logoutOwner } from "../../lib/auth/owner-auth";

const mailLogout = new Hono<{ Bindings: Env }>();

/**
 * End one mail session. Body: { refreshToken }. For clients that hold no
 * console session (the iPhone app); others use POST /console/logout.
 */
mailLogout.post("/", async (c) => {
  const denied = await requireMailSession(c);
  if (denied) return denied;
  const body = (await c.req.json().catch(() => null)) as { refreshToken?: unknown } | null;
  if (typeof body?.refreshToken !== "string" || !body.refreshToken.trim()) {
    return c.json({ error: "refreshToken is required" }, 400);
  }
  await logoutOwner(c.env, body.refreshToken);
  return c.json({ ok: true });
});

export { mailLogout };
