import { eq } from "drizzle-orm";
import type { AppDb } from "./index";
import { ownerConfig } from "./schema";

export type OwnerLoginConfig = {
  ownerEmail: string | null;
  workerUrl: string | null;
  cfAccountId: string | null;
};

export async function getOwnerLoginConfig(
  db: AppDb,
): Promise<OwnerLoginConfig | null> {
  if (!db) return null;
  try {
    const row = await db.select().from(ownerConfig).where(eq(ownerConfig.id, 1)).get();
    if (!row) return null;
    return {
      ownerEmail: row.ownerEmail ?? null,
      workerUrl: row.workerUrl ?? null,
      cfAccountId: row.cfAccountId ?? null,
    };
  } catch {
    // owner_config missing or unreadable (empty D1): nothing recorded yet.
    return null;
  }
}

export async function setOwnerConfig(
  db: AppDb,
  input: { ownerEmail: string; workerUrl: string },
): Promise<void> {
  if (!db) return;
  await db
    .insert(ownerConfig)
    .values({
      id: 1,
      ownerEmail: input.ownerEmail,
      workerUrl: input.workerUrl,
    })
    .onConflictDoUpdate({
      target: ownerConfig.id,
      set: {
        ownerEmail: input.ownerEmail,
        workerUrl: input.workerUrl,
      },
    })
    .run();
}
