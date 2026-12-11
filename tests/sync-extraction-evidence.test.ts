import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OfflineQueue, extractionDigest } from "../agent/src/queue/queue";
import { NormalSyncRecoveryStore, type NormalSyncRecoveryManifest } from "../agent/src/recovery";
import { syncUploadPayloadSha256, type DrugUsageRecord } from "@/lib/shared/canonical";
import { canReplaceOutstandingSync } from "@/lib/shared/sync-control";
import { assertBatchCoverage, requiresBatchCoverage } from "@/lib/services/sync-completion";

const batchRef = "WEB-fixture-05954";
const record: DrugUsageRecord = {
  visitNo: 1, drugCode: "D1", drugName: "Fixture", drugType: "01",
  quantity: 1, unit: null, unitCode: null, clinic: null, usageDate: "2026-12-11",
};
const manifest: NormalSyncRecoveryManifest = {
  schemaVersion: 1, intent: "NORMAL", batchRef, mode: "MANUAL_RANGE",
  rangeFrom: "2025-10-01", rangeTo: "2026-12-11", pcucode: "00001", sourceVersion: null,
  recordsRead: 2, recordsSent: 0, verifiedThrough: "2026-12-11", phase: "UPLOADING",
  createdAt: "2026-12-11T00:00:00Z",
};
const receipt = (sequence: number, accepted: number, rejected = 0) => ({
  chunkRef: `${batchRef}:${String(sequence).padStart(6, "0")}`,
  payloadSha256: "a".repeat(64), status: "COMPLETED", accepted, rejected,
});

describe("exact extraction ledger", () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), "sdc-extraction-test-")); });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  it.each([[43588, 43589], [43603, 43604], [2, 1], [1, 1], [3, 0], [0, 0]])(
    "preserves estimate %i and reconciles %i actual rows after restart", (estimate, actual) => {
      const store = new NormalSyncRecoveryStore(root);
      store.save({ ...manifest, recordsRead: estimate });
      expect(new NormalSyncRecoveryStore(root).load()?.extraction).toBeUndefined();
      const queue = new OfflineQueue(root);
      const hashes: string[] = [];
      for (let offset = 0; offset < actual; offset += 500) {
        const chunk = { batchRef, pcucode: manifest.pcucode, sourceVersion: null,
          sequence: hashes.length + 1,
          records: Array.from({ length: Math.min(500, actual - offset) },
            (_, index) => ({ ...record, visitNo: offset + index + 1 })),
        };
        queue.enqueue(chunk);
        hashes.push(syncUploadPayloadSha256(chunk));
        queue.ack(queue.list()[0], 0, chunk.records.length);
      }
      expect(store.load()?.extraction).toBeUndefined();
      const extraction = { rows: actual, finalSequence: hashes.length, digest: extractionDigest(hashes) };
      store.save({ ...manifest, recordsRead: estimate, recordsSent: actual, extraction });
      expect(new NormalSyncRecoveryStore(root).load()).toMatchObject({ recordsRead: estimate, extraction });
      expect(new OfflineQueue(root).durableCoverage(batchRef, extraction)).toEqual({
        rows: actual, rejected: 0, unacknowledged: 0,
      });
    },
  );

  it("rejects changed payloads before or after persisting EOF and detects missing receipts", () => {
    const queue = new OfflineQueue(root);
    const chunk = { batchRef, pcucode: manifest.pcucode, sourceVersion: null, sequence: 1, records: [record] };
    const pending = queue.enqueue(chunk);
    const pendingBytes = readFileSync(pending);
    const extraction = { rows: 1, finalSequence: 1, digest: extractionDigest([syncUploadPayloadSha256(chunk)]) };
    queue.ack(queue.list()[0], 0, 1);
    expect(() => queue.enqueue({ ...chunk, records: [{ ...record, quantity: 2 }] }))
      .toThrow("Acknowledged chunk payload changed during recovery");

    writeFileSync(pending, pendingBytes);
    expect(queue.durableCoverage(batchRef, extraction).unacknowledged).toBe(0);
    writeFileSync(pending, JSON.stringify({ ...chunk, records: [{ ...record, quantity: 2 }] }));
    expect(() => queue.durableCoverage(batchRef, extraction)).toThrow("Ambiguous acknowledged coverage");
    rmSync(pending);
    rmSync(join(root, "queue", "receipts", `${batchRef}__000001.json`));
    expect(() => queue.durableCoverage(batchRef, extraction)).toThrow("do not match completed extraction");
  });
});

describe("Central batch-scoped coverage", () => {
  const exact = { batchRef, sent: 3, accepted: 2, rejected: 1, ownedFacts: 2, chunkSize: 2,
    receipts: [receipt(1, 1, 1), receipt(2, 1)] };
  it("keeps v1.1.21 on its existing completion path", () => {
    expect(requiresBatchCoverage("1.1.21")).toBe(false);
    expect(requiresBatchCoverage("1.1.22")).toBe(true);
    expect(() => assertBatchCoverage(exact)).not.toThrow();
  });
  it.each([
    [receipt(1, 2)],
    [receipt(1, 1, 1), receipt(1, 1)],
    [receipt(1, 1, 1), receipt(3, 1)],
    [receipt(1, 1, 1), { ...receipt(2, 1), payloadSha256: "invalid" }],
    [receipt(1, 1, 1), { ...receipt(2, 1), status: "PROCESSING" }],
    [receipt(1, 1, 1), receipt(2, 0)],
  ])("rejects an incomplete or contradictory receipt ledger (%j, %j)", (...receipts) => {
    expect(() => assertBatchCoverage({ ...exact, receipts })).toThrow("Receipt-backed coverage");
  });
  it("requires exact facts owned by the addressed batch, even if other batches have a surplus", () => {
    expect(() => assertBatchCoverage({ ...exact, ownedFacts: 1 })).toThrow("Receipt-backed coverage");
    expect(() => assertBatchCoverage({ ...exact, ownedFacts: 3 })).toThrow("Receipt-backed coverage");
  });
});

it("keeps healthy outstanding requests and permits only exact failed recovery supersession", () => {
  const open = { batchRef, batchStatus: "UPLOADING", agentStatus: "ERROR", lastError: "Connection timed out" };
  expect(canReplaceOutstandingSync(open)).toBe(false);
  expect(canReplaceOutstandingSync({ ...open, batchStatus: "FAILED" })).toBe(true);
  const lastError = `Acknowledged chunk payload changed during recovery (${batchRef}:88)`;
  expect(canReplaceOutstandingSync({ ...open, lastError })).toBe(true);
  expect(canReplaceOutstandingSync({ ...open, lastError, agentStatus: "SYNCING" })).toBe(false);
  expect(canReplaceOutstandingSync({ ...open, lastError, batchRef: "WEB-other" })).toBe(false);
});
