// @ts-ignore node:test types are not bundled under @cloudflare/workers-types
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { setupDomainOnCloudflare } from "./domain-setup.ts";

const GOOGLE_MX = { id: "mx1", type: "MX", name: "a.com", content: "aspmx.l.google.com", priority: 1 };

function fakeCf(over: Record<string, unknown> = {}) {
  const calls: string[] = [];
  let mx: unknown[] = (over.mx as unknown[]) ?? [];
  const cf = {
    getZoneForDomain: async () => ({ id: "z1", name: "a.com", status: "active" }),
    createZone: async () => {
      calls.push("createZone");
      return { id: "z2", name: "a.com", status: "pending" };
    },
    getEmailRoutingSettings: async () => ({ enabled: false }),
    enableEmailRouting: async () => {
      calls.push("enable");
      return { enabled: true };
    },
    listDnsRecords: async () => mx,
    deleteDnsRecord: async (_zone: string, id: string) => {
      calls.push(`delete:${id}`);
      mx = [];
    },
    ...over,
  };
  return { cf: cf as never, calls };
}

const fail = (message: string) => async () => {
  throw new Error(message);
};

describe("setupDomainOnCloudflare", () => {
  it("turns on Email Routing for an existing zone", async () => {
    const { cf, calls } = fakeCf();
    assert.deepEqual(await setupDomainOnCloudflare(cf, "a.com"), {
      zoneId: "z1",
      mxConflicts: [],
      warnings: [],
    });
    assert.deepEqual(calls, ["enable"]);
  });

  it("reports why the zone could not be created", async () => {
    const { cf } = fakeCf({ getZoneForDomain: async () => null, createZone: fail("no zone create") });
    const result = await setupDomainOnCloudflare(cf, "a.com");
    assert.equal(result.zoneId, null);
    assert.deepEqual(result.warnings, [{ step: "zone", error: "no zone create" }]);
  });

  it("reports a failed Email Routing enable on an active zone", async () => {
    const { cf } = fakeCf({ enableEmailRouting: fail("[10000] Authentication error") });
    const result = await setupDomainOnCloudflare(cf, "a.com");
    assert.deepEqual(result.warnings, [{ step: "routing", error: "[10000] Authentication error" }]);
  });

  it("stays quiet about routing while a new zone waits for nameservers", async () => {
    const { cf } = fakeCf({ getZoneForDomain: async () => null, enableEmailRouting: fail("zone not active") });
    const result = await setupDomainOnCloudflare(cf, "a.com");
    assert.deepEqual(result, { zoneId: "z2", mxConflicts: [], warnings: [] });
  });

  it("never deletes another provider's MX records without approval", async () => {
    const { cf, calls } = fakeCf({ mx: [GOOGLE_MX] });
    const result = await setupDomainOnCloudflare(cf, "a.com");
    assert.equal(result.mxConflicts.length, 1);
    assert.deepEqual(calls, []);
  });

  it("deletes them and enables routing once approved", async () => {
    const { cf, calls } = fakeCf({ mx: [GOOGLE_MX] });
    const result = await setupDomainOnCloudflare(cf, "a.com", { forceMxResolve: true });
    assert.deepEqual(result.mxConflicts, []);
    assert.deepEqual(calls, ["delete:mx1", "enable"]);
  });
});
