// @ts-ignore node:test types are not bundled under @cloudflare/workers-types
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { onboardSendingDomain } from "./sending-onboard.ts";
import { isSendingOwnedDnsRecord } from "./sending-onboard-dns.ts";

describe("isSendingOwnedDnsRecord", () => {
  it("matches only cf-bounce MX/TXT — not Email Routing DMARC/DKIM", () => {
    assert.equal(
      isSendingOwnedDnsRecord(
        { type: "MX", name: "cf-bounce.relaybase.xyz" },
        "relaybase.xyz",
      ),
      true,
    );
    assert.equal(
      isSendingOwnedDnsRecord(
        { type: "TXT", name: "cf-bounce.relaybase.xyz" },
        "relaybase.xyz",
      ),
      true,
    );
    assert.equal(
      isSendingOwnedDnsRecord(
        { type: "TXT", name: "_dmarc.relaybase.xyz" },
        "Relaybase.xyz",
      ),
      false,
    );
    assert.equal(
      isSendingOwnedDnsRecord(
        { type: "TXT", name: "cf2024-1._domainkey.relaybase.xyz" },
        "relaybase.xyz",
      ),
      false,
    );
    assert.equal(
      isSendingOwnedDnsRecord(
        { type: "MX", name: "relaybase.xyz" },
        "relaybase.xyz",
      ),
      false,
    );
  });
});

describe("onboardSendingDomain", () => {
  function fakeCf(rows: Array<{ name: string; enabled: boolean }>, records: unknown[]) {
    const calls: string[] = [];
    const cf = {
      resolveZoneId: async () => "z1",
      listZones: async () => [{ id: "z1", name: "a.com" }],
      listSendingSubdomains: async () => rows,
      hasSendingBounceMx: async () => records.some((r) => (r as { type: string }).type === "MX"),
      listDnsRecords: async (_z: string, q: { type?: string }) =>
        records.filter((r) => (r as { type: string }).type === q.type),
      deleteDnsRecord: async () => void calls.push("delete"),
      createSendingSubdomain: async (_z: string, name: string) => {
        calls.push(`create:${name}`);
        rows.push({ name, enabled: true });
      },
      updateSendingSubdomain: async () => void calls.push("update"),
    };
    return { cf: cf as never, calls };
  }
  const bounce = (type: string) => ({ id: type, type, name: "cf-bounce.a.com", content: "x" });

  it("leaves a domain that already sends alone, even when asked to replace records", async () => {
    const { cf, calls } = fakeCf([{ name: "a.com", enabled: true }], [bounce("MX"), bounce("TXT")]);
    const result = await onboardSendingDomain(cf, "a.com", { confirmReplace: true });
    assert.equal(result.ok, true);
    assert.deepEqual(calls, []);
  });

  it("onboards a domain with no sending setup", async () => {
    const { cf, calls } = fakeCf([], []);
    const result = await onboardSendingDomain(cf, "a.com");
    assert.equal(result.ok && result.domain.status, "ready");
    assert.deepEqual(calls, ["create:a.com"]);
  });

  it("asks before replacing leftover records", async () => {
    const { cf, calls } = fakeCf([], [bounce("TXT")]);
    const result = await onboardSendingDomain(cf, "a.com");
    assert.equal(!result.ok && result.code, "needs_confirm");
    assert.deepEqual(calls, []);
  });
});
