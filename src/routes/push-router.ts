import { Hono } from "hono";
import type { Env } from "../env";
import {
  deletePushDevice,
  getPushDevice,
  isPushDeviceId,
  listPushDevices,
  parsePushDeviceInput,
  pushDeviceView,
  recordPushResult,
  savePushDevice,
} from "../lib/push/push-devices";
import { sendPush } from "../lib/push/push-relay";

/** Who a phone rings for: `email` null is the owner, else that one address. */
export type PushIdentity = { identityKey: string; email: string | null };

/**
 * Phones that ring for new mail. Mounted at `/mail/push` (owner mail session)
 * and `/mobile/push` (teammate password). A teammate is always `team:{email}`
 * here, never folded to the owner: their password reads one address, so it
 * must ring for one address.
 */
export function createPushRouter(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  resolveIdentity: (c: any) => Promise<PushIdentity | Response>,
) {
  const router = new Hono<{ Bindings: Env; Variables: { push: PushIdentity } }>();

  router.use("*", async (c, next) => {
    const identity = await resolveIdentity(c);
    if (identity instanceof Response) return identity;
    if (!c.env.RELAYBASE_DB) return c.json({ error: "Product database is not configured" }, 503);
    c.set("push", identity);
    await next();
  });

  router.get("/devices", async (c) => {
    const devices = await listPushDevices(c.env.RELAYBASE_DB!, c.get("push").identityKey);
    return c.json({ devices: devices.map(pushDeviceView) });
  });

  router.put("/devices/:deviceId", async (c) => {
    const deviceId = c.req.param("deviceId");
    if (!isPushDeviceId(deviceId)) return c.json({ error: "Device id is not valid" }, 400);
    const input = parsePushDeviceInput(await c.req.json().catch(() => null));
    if ("error" in input) return c.json(input, 400);
    const device = await savePushDevice(c.env.RELAYBASE_DB!, c.get("push"), deviceId, input);
    return c.json({ device: pushDeviceView(device) });
  });

  router.delete("/devices/:deviceId", async (c) => {
    await deletePushDevice(c.env.RELAYBASE_DB!, c.get("push").identityKey, c.req.param("deviceId"));
    return c.json({ ok: true });
  });

  router.post("/devices/:deviceId/test", async (c) => {
    const db = c.env.RELAYBASE_DB!;
    const device = await getPushDevice(db, c.get("push").identityKey, c.req.param("deviceId"));
    if (!device) return c.json({ error: "This phone is not registered" }, 404);
    const result = await sendPush(device, {
      v: 1,
      type: "test",
      title: "Relaybase",
      body: "Notifications are working on this phone.",
    });
    await recordPushResult(db, device, result);
    if (result.kind === "sent") return c.json({ ok: true });
    if (result.kind === "gone") {
      return c.json({ error: "Apple no longer knows this phone. Open the app again." }, 410);
    }
    return c.json({ error: result.error }, 503);
  });

  return router;
}
