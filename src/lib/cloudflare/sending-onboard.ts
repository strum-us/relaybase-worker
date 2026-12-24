import {
  SendingOnboardApiMissingError,
  type CfDnsRecord,
  type CloudflareClient,
} from "./cloudflare-client.ts";
import {
  CF_WORKERS_PAID_REQUIRED_CODE,
  CF_GRANT_PERMISSION_ERROR_CODE,
  cloudflareSendErrorBody,
  isCloudflarePlanError,
  isCloudflarePermissionError,
} from "./cloudflare-api-hints.ts";
import { isSendingOwnedDnsRecord } from "./sending-onboard-dns.ts";
import {
  collectSendingHealth,
  sendingDashboardUrl,
  sendingRowMatchesDomain,
  type SendingHealthDomain,
} from "./sending-health.ts";

export { isSendingOwnedDnsRecord } from "./sending-onboard-dns.ts";

export type SendingDnsConflict = {
  id: string;
  type: string;
  name: string;
  content: string;
  priority: number | null;
};

export type SendingOnboardResult =
  | { ok: true; domain: SendingHealthDomain }
  | {
      ok: false;
      code: "no_zone";
      domain: string;
      error: string;
    }
  | {
      ok: false;
      code: "needs_confirm";
      domain: string;
      zoneId: string;
      records: SendingDnsConflict[];
      error: string;
    }
  | {
      ok: false;
      code: "unavailable";
      domain: string;
      error: string;
      cloudflareSendingUrl: string | null;
    }
  | {
      ok: false;
      code: typeof CF_WORKERS_PAID_REQUIRED_CODE;
      domain: string;
      error: string;
    }
  | {
      ok: false;
      code: "cf_reconnect_required";
      domain: string;
      error: string;
    };

const NO_ZONE_ERROR =
  "This domain is not a zone on the connected Cloudflare account.";
const CONFIRM_ERROR =
  "These DNS records would be replaced. Confirm to delete them and continue.";

function toConflict(record: CfDnsRecord): SendingDnsConflict {
  return {
    id: record.id,
    type: record.type,
    name: record.name,
    content: record.content,
    priority: record.priority ?? null,
  };
}

export async function listSendingDnsConflicts(
  cf: CloudflareClient,
  zoneId: string,
  domain: string,
): Promise<SendingDnsConflict[]> {
  const d = domain.trim().toLowerCase();
  const bounce = `cf-bounce.${d}`;
  const [mxBounce, txtBounce] = await Promise.all([
    cf.listDnsRecords(zoneId, { type: "MX", name: bounce }),
    cf.listDnsRecords(zoneId, { type: "TXT", name: bounce }),
  ]);
  const seen = new Set<string>();
  const out: SendingDnsConflict[] = [];
  for (const record of [...mxBounce, ...txtBounce]) {
    if (!isSendingOwnedDnsRecord(record, d) || seen.has(record.id)) continue;
    seen.add(record.id);
    out.push(toConflict(record));
  }
  return out;
}

async function enableOrCreateSending(
  cf: CloudflareClient,
  zoneId: string,
  domain: string,
): Promise<void> {
  const rows = await cf.listSendingSubdomains(zoneId);
  const match = rows.find((row) => sendingRowMatchesDomain(row.name, domain));
  if (match && !match.enabled) {
    await cf.updateSendingSubdomain(zoneId, match.name, { enabled: true });
    return;
  }
  if (match?.enabled) return;
  await cf.createSendingSubdomain(zoneId, domain);
}

export async function onboardSendingDomain(
  cf: CloudflareClient,
  domainInput: string,
  opts: {
    confirmReplace?: boolean;
    accountId?: string;
  } = {},
): Promise<SendingOnboardResult> {
  const domain = domainInput.trim().toLowerCase();
  const zoneId = await cf.resolveZoneId(domain);
  if (!zoneId) {
    return { ok: false, code: "no_zone", domain, error: NO_ZONE_ERROR };
  }

  // Already on: its cf-bounce records are Email Sending's own, nothing to replace.
  const current = await collectSendingHealth([domain], cf, {
    accountId: opts.accountId,
  });
  if (current.domains[0]?.status === "ready") {
    return { ok: true, domain: current.domains[0] };
  }

  const records = await listSendingDnsConflicts(cf, zoneId, domain);
  if (records.length > 0 && !opts.confirmReplace) {
    return {
      ok: false,
      code: "needs_confirm",
      domain,
      zoneId,
      records,
      error: CONFIRM_ERROR,
    };
  }
  if (opts.confirmReplace) {
    for (const record of records) {
      try {
        await cf.deleteDnsRecord(zoneId, record.id);
      } catch (error) {
        const message = error instanceof Error ? error.message : "";
        if (message.includes("[1046]")) continue;
        throw error;
      }
    }
  }

  try {
    await enableOrCreateSending(cf, zoneId, domain);
  } catch (error) {
    if (error instanceof SendingOnboardApiMissingError) {
      return {
        ok: false,
        code: "unavailable",
        domain,
        error: error.message,
        cloudflareSendingUrl: sendingDashboardUrl(opts.accountId),
      };
    }
    const message = error instanceof Error ? error.message : "";
    if (isCloudflarePlanError(message)) {
      const body = cloudflareSendErrorBody(message);
      return {
        ok: false,
        code: CF_WORKERS_PAID_REQUIRED_CODE,
        domain,
        error: body.error,
      };
    }
    // Cloudflare refused the call made on the stored grant (Email Sending scope missing or revoked).
    if (isCloudflarePermissionError(message)) {
      return {
        ok: false,
        code: "cf_reconnect_required",
        domain,
        error:
          "The Cloudflare connection does not allow Email Sending. Reconnect Cloudflare from Settings › Cloudflare.",
      };
    }
    throw error;
  }

  const snapshot = await collectSendingHealth([domain], cf, {
    accountId: opts.accountId,
  });
  const row = snapshot.domains[0];
  if (!row) {
    return {
      ok: false,
      code: "unavailable",
      domain,
      error: "Onboard finished but sending health returned no row.",
      cloudflareSendingUrl: sendingDashboardUrl(opts.accountId),
    };
  }
  return { ok: true, domain: row };
}
