import type { CloudflareClient } from "./cloudflare-client.ts";
import type { CfZoneDetails } from "./cloudflare-zones.ts";
import {
  clearConflictingMxRecords,
  findConflictingMxRecords,
  type MxConflictRecord,
} from "./inbound-routing.ts";

/**
 * A Cloudflare step that failed while adding a domain. The domain is still
 * added to Relaybase; the app shows these instead of reporting it as ready.
 */
export type DomainSetupWarning = {
  step: "connection" | "zone" | "routing";
  error: string;
};

export type DomainSetupResult = {
  zoneId: string | null;
  /** Non-empty: Email Routing is blocked until these apex MX records are removed. */
  mxConflicts: MxConflictRecord[];
  warnings: DomainSetupWarning[];
};

type DomainSetupCf = Pick<
  CloudflareClient,
  | "getZoneForDomain"
  | "createZone"
  | "getEmailRoutingSettings"
  | "enableEmailRouting"
  | "listDnsRecords"
  | "deleteDnsRecord"
>;

export function setupErrorText(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.trim() ? error.message : fallback;
}

/** Find or create the zone, then turn on Email Routing. Never throws: failures come back as warnings. */
export async function setupDomainOnCloudflare(
  client: DomainSetupCf,
  domain: string,
  opts: { forceMxResolve?: boolean } = {},
): Promise<DomainSetupResult> {
  const cf = client as CloudflareClient;
  let zone: CfZoneDetails | null;
  try {
    zone = (await cf.getZoneForDomain(domain)) ?? (await cf.createZone(domain));
  } catch (error) {
    return {
      zoneId: null,
      mxConflicts: [],
      warnings: [
        {
          step: "zone",
          error: setupErrorText(error, `Could not add ${domain} to Cloudflare.`),
        },
      ],
    };
  }

  const zoneId = zone.id;
  try {
    const conflicts = await findConflictingMxRecords(cf, zoneId, domain);
    if (conflicts.length > 0) {
      if (!opts.forceMxResolve) {
        return { zoneId, mxConflicts: conflicts, warnings: [] };
      }
      await clearConflictingMxRecords(cf, zoneId, domain);
    }
    const routing = await cf.getEmailRoutingSettings(zoneId);
    if (!routing.enabled) await cf.enableEmailRouting(zoneId);
  } catch (error) {
    // [2008]: Cloudflare itself found MX records of another provider.
    if (error instanceof Error && error.message.includes("[2008]")) {
      const conflicts = await findConflictingMxRecords(cf, zoneId, domain).catch(
        () => [],
      );
      return { zoneId, mxConflicts: conflicts, warnings: conflicts.length ? [] : [routingWarning(error)] };
    }
    // A zone still waiting for its nameservers reports that itself (ZONE_PENDING);
    // routing is turned on again when the first address is added.
    if (zone.status && zone.status !== "active") {
      return { zoneId, mxConflicts: [], warnings: [] };
    }
    return { zoneId, mxConflicts: [], warnings: [routingWarning(error)] };
  }
  return { zoneId, mxConflicts: [], warnings: [] };
}

function routingWarning(error: unknown): DomainSetupWarning {
  return {
    step: "routing",
    error: setupErrorText(error, "Could not turn on Email Routing."),
  };
}
