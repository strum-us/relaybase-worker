import assert from "node:assert/strict";
import { test } from "node:test";

import { listSendLogs } from "./send-logs.ts";

function fakeBucket(logs: { id: string; at: string }[]) {
  const reads: string[] = [];
  const bucket = {
    async list() {
      return {
        objects: logs.map((l) => ({ key: `sent/_sendlog/${l.id}.json`, uploaded: new Date(l.at) })),
        truncated: false,
      };
    },
    async get(key: string) {
      reads.push(key);
      const log = logs.find((l) => key.endsWith(`/${l.id}.json`));
      return log ? { text: async () => JSON.stringify({ ...log, ok: true, domain: null }) } : null;
    },
  };
  return { bucket: bucket as unknown as R2Bucket, reads };
}

const LOGS = [
  { id: "old", at: "2026-11-01T00:00:00.000Z" },
  { id: "new", at: "2026-12-20T00:00:00.000Z" },
];

test("since skips older logs without reading them", async () => {
  const { bucket, reads } = fakeBucket(LOGS);
  const { logs } = await listSendLogs(bucket, { since: Date.parse("2026-12-01T00:00:00.000Z") });
  assert.deepEqual(logs.map((l) => l.id), ["new"]);
  assert.deepEqual(reads, ["sent/_sendlog/new.json"]);
});

test("without since every log is read", async () => {
  const { bucket } = fakeBucket(LOGS);
  const { logs } = await listSendLogs(bucket);
  assert.deepEqual(logs.map((l) => l.id), ["new", "old"]);
});
