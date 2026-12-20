import { Hono } from "hono";
import type { Env } from "../../env";
import { requireSchemaAuth } from "../../lib/auth/auth";
import {
  anyProbeTableExists,
  applyPendingMigrations,
} from "../../lib/d1/d1-migrations";

const consoleInitDb = new Hono<{ Bindings: Env }>();

/**
 * POST /console/init-db
 *
 * Empty D1 only. If any probe table already exists, returns 409 and writes
 * nothing — including when the body has `{ clear: true }`. Existing databases
 * use POST /console/migrate-db. To wipe, delete the D1s in Cloudflare and
 * create empty ones, then call this again.
 *
 * Auth: owner console session, or Cloudflare OAuth account proof
 * (`X-Cf-Access-Token`, install / upgrade).
 */
consoleInitDb.post("/", async (c) => {
  const denied = await requireSchemaAuth(c);
  if (denied) return denied;

  const probe = await anyProbeTableExists(c.env);
  if (probe.alreadyInitialized) {
    return c.json(
      {
        ok: false,
        error: "DB_ALREADY_INITIALIZED",
        alreadyInitialized: true,
        applied: [],
        skipped: [],
        results: probe.results,
      },
      409,
    );
  }

  const applied = await applyPendingMigrations(c.env);
  if (applied.errors.length > 0) {
    return c.json(
      {
        ok: false,
        alreadyInitialized: false,
        applied: applied.applied,
        skipped: applied.skipped,
        results: applied.results,
        error: applied.errors.join("; "),
      },
      500,
    );
  }

  return c.json({
    ok: true,
    alreadyInitialized: false,
    applied: applied.applied,
    skipped: applied.skipped,
    results: applied.results,
  });
});

export { consoleInitDb };
