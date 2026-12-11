import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parse } from "dotenv";
import { drizzle } from "drizzle-orm/mysql2";
import { migrate } from "drizzle-orm/mysql2/migrator";
import mysql from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { OfflineQueue } from "../agent/src/queue/queue";
import { coversRecovery, NormalSyncRecoveryStore } from "../agent/src/recovery";
import type { AuthenticatedAgent } from "@/lib/agent-auth/verify";
import { syncUploadPayloadSha256 } from "@/lib/shared/canonical";

const date = "2026-11-05";
const range = { from: "2026-10-29", to: date };
const manifest = {
  schemaVersion: 1 as const, intent: "NORMAL" as const, batchRef: "SYNC-20261105-000427",
  mode: "INCREMENTAL" as const, rangeFrom: range.from, rangeTo: range.to,
  pcucode: "05957", sourceVersion: null, recordsRead: 1, recordsSent: 1,
  verifiedThrough: date, phase: "UPLOADING" as const, createdAt: "2026-11-05T01:00:00Z",
};

const record = {
  visitNo: 42, drugCode: "SYNTHETIC", drugName: "Synthetic", drugType: "01", quantity: 1,
  unit: null, unitCode: null, clinic: null, usageDate: date,
};

describe("manual Agent recovery evidence", () => {
  it("keeps deferred work across restart and only deletes the exact covered batch", () => {
    const path = mkdtempSync(join(tmpdir(), "sdc-purge-phase1-"));
    try {
      const queue = new OfflineQueue(path);
      const store = new NormalSyncRecoveryStore(path);
      const old = { batchRef: manifest.batchRef, pcucode: manifest.pcucode, sourceVersion: null, records: [record] };
      store.save(manifest);
      queue.enqueue({ ...old, sequence: 1 });
      queue.ack(queue.list()[0]);
      queue.enqueue({ ...old, sequence: 2 });
      queue.enqueue({ ...old, sequence: 3 });
      queue.fail(queue.list().find((item) => item.sequence === 3)!, "fixture", true);
      const unrelated = queue.enqueue({ ...old, batchRef: "SYNC-OTHER-000001", sequence: 1 });
      const unrelatedBytes = readFileSync(unrelated);
      expect(coversRecovery({ from: date, to: date }, manifest)).toBe(false);
      expect(coversRecovery(range, manifest)).toBe(true);
      store.defer(manifest);
      store.save({ ...manifest, batchRef: "WEB-FIXTURE-000001", explicitManual: true, supersedesBatchRef: old.batchRef });
      const restarted = new NormalSyncRecoveryStore(path);
      expect(restarted.deferred()).toEqual([manifest]);
      expect(restarted.load()?.supersedesBatchRef).toBe(old.batchRef);
      expect(() => queue.discardSupersededBatch(old.batchRef, { from: "2026-10-01", to: "2026-10-31" }))
        .toThrow("preserved");
      expect(queue.count("FAILED", old.batchRef)).toBe(1);
      queue.discardSupersededBatch(old.batchRef, range);
      queue.discardSupersededBatch(old.batchRef, range);
      expect(queue.count("PENDING", old.batchRef)).toBe(0);
      expect(queue.count("FAILED", old.batchRef)).toBe(0);
      expect(existsSync(join(path, "queue", "receipts", `${old.batchRef}__000001.json`))).toBe(false);
      expect(readFileSync(unrelated)).toEqual(unrelatedBytes);
      restarted.clearDeferred(old.batchRef);
      expect(restarted.load()?.batchRef).toBe("WEB-FIXTURE-000001");
    } finally {
      rmSync(path, { recursive: true, force: true });
    }
  });
});

const actor = { actorId: "fixture-admin", actorLabel: "Synthetic", ip: null };
const fixtureAgent = (agentId: string, facilityId = "f1") => ({
  agentId, facilityId, expectedPcucode: facilityId === "f1" ? "05957" : "05959",
  facilityCode: facilityId, syncRequestedFrom: null, syncRequestedTo: null,
}) as AuthenticatedAgent;

describe.skipIf(process.env.SDC_PHASE1_MYSQL_FIXTURE !== "1")("purge on disposable loopback MySQL schema", () => {
  const schemaName = `sdc_phase1_${randomUUID().replaceAll("-", "")}`;
  let control: mysql.Connection | undefined;
  let sql: mysql.Connection | undefined;
  let created = false;
  let sync: typeof import("@/lib/services/sync");

  beforeAll(async () => {
    const url = new URL(parse(readFileSync(".env.local")).DATABASE_URL);
    if (url.protocol !== "mysql:" || url.hostname !== "127.0.0.1" ||
        (url.port || "3306") !== "3306" || url.pathname !== "/sdc_fleet_central") {
      throw new Error("Fixture requires local Laragon Central settings and port 3306");
    }
    url.search = "";
    url.pathname = "/";
    control = await mysql.createConnection(url.toString());
    await control.query(`CREATE DATABASE \`${schemaName}\``);
    created = true;
    url.pathname = `/${schemaName}`;
    vi.stubEnv("DATABASE_URL", url.toString());
    sql = await mysql.createConnection(url.toString());
    await migrate(drizzle(sql), { migrationsFolder: "./drizzle" });
    await sql.query("INSERT INTO facilities (id, code, jhcis_pcucode, name) VALUES ('f1','F1','05957','Synthetic 1'),('f2','F2','05959','Synthetic 2')");
    await sql.query("INSERT INTO agents (id, name, facility_id, last_synced_visit_date) VALUES ('a1','A1','f1','2026-11-10'),('a2','A2','f1','2026-11-10'),('b1','B1','f2','2026-11-10')");
    sync = await import("@/lib/services/sync");
  }, 45_000);

  afterAll(async () => {
    await global.__centralPool?.end();
    global.__centralPool = undefined;
    global.__centralDb = undefined;
    await sql?.end();
    if (created && /^sdc_phase1_[a-f0-9]{32}$/.test(schemaName)) {
      await control!.query(`DROP DATABASE \`${schemaName}\``);
    }
    await control?.end();
    vi.unstubAllEnvs();
  }, 20_000);

  const start = (agent: AuthenticatedAgent, batchRef: string, from = range.from, to = range.to) =>
    sync.startBatch({ agent, batchRef, rangeFrom: from, rangeTo: to, mode: "MANUAL_RANGE", recordsRead: 1 });
  const chunk = (agent: AuthenticatedAgent, batchRef: string, row = record) => {
    const body = { batchRef, pcucode: agent.expectedPcucode, sourceVersion: null, records: [row] };
    return { ...body, agent, chunkRef: `${batchRef}:000001`, payloadSha256: syncUploadPayloadSha256(body) };
  };
  const close = (agent: AuthenticatedAgent, batchId: string, batchRef: string) =>
    sync.completeBatch({ agent, batchId, batchRef, status: "COMPLETED", recordsRead: 1, recordsSent: 1, lastVisitDate: date });
  const purge = (requestId = randomUUID()) =>
    sync.purgeFacilityUsage({ facilityId: "f1", ...range, audit: { ...actor, requestId } });

  it("atomically fences old receipts, legacy uploads and completions for all affected Agents; a replay cannot delete new work", async () => {
    const a1 = fixtureAgent("a1");
    const a2 = fixtureAgent("a2");
    const b1 = fixtureAgent("b1", "f2");
    const closed = await start(a1, "SYNC-CLOSED-1");
    const active = await start(a2, "SYNC-OPEN-001");
    const outside = await start(a2, "SYNC-OUTSIDE", "2026-11-06", "2026-11-06");
    const other = await start(b1, "SYNC-OTHER-001");
    await sync.ingestIdempotentUsageChunk(chunk(a1, "SYNC-CLOSED-1"));
    await close(a1, closed.batchId, "SYNC-CLOSED-1");
    await sync.ingestIdempotentUsageChunk(chunk(b1, "SYNC-OTHER-001"));

    const key = randomUUID();
    const applied = await purge(key);
    expect(applied).toMatchObject({ deletedRows: 1, invalidatedBatches: 2, watermarkResetTo: "2026-10-28" });
    await expect(sync.ingestIdempotentUsageChunk(chunk(a1, "SYNC-CLOSED-1"))).rejects.toMatchObject({ code: "BATCH_INVALIDATED" });
    await expect(sync.ingestUsageRecords({ ...chunk(a2, "SYNC-OPEN-001"), batchId: active.batchId }))
      .rejects.toMatchObject({ code: "BATCH_INVALIDATED" });
    await expect(close(a1, closed.batchId, "SYNC-CLOSED-1")).rejects.toMatchObject({ code: "BATCH_INVALIDATED" });
    await expect(start(a2, "SYNC-OPEN-001")).rejects.toMatchObject({ code: "BATCH_INVALIDATED" });
    await expect(sync.ingestIdempotentUsageChunk(chunk(a2, "SYNC-OUTSIDE"))).rejects.toMatchObject({ code: "RECORD_OUTSIDE_BATCH" });
    expect((await start(a2, "SYNC-OUTSIDE")).batchId).toBe(outside.batchId);
    expect((await start(b1, "SYNC-OTHER-001")).batchId).toBe(other.batchId);

    const fresh = await start(a1, "SYNC-FRESH-1");
    await sync.ingestIdempotentUsageChunk(chunk(a1, "SYNC-FRESH-1"));
    expect(await purge(key)).toEqual(applied);
    const [facts] = await sql!.query<mysql.RowDataPacket[]>("SELECT facility_id FROM drug_usage ORDER BY facility_id");
    expect(facts.map((row) => row.facility_id)).toEqual(["f1", "f2"]);
    await close(a1, fresh.batchId, "SYNC-FRESH-1");
    const [counts] = await sql!.query<mysql.RowDataPacket[]>("SELECT COUNT(*) AS total FROM sync_upload_receipts");
    expect(counts[0].total).toBe(3);
    const [batches] = await sql!.query<mysql.RowDataPacket[]>("SELECT status FROM sync_batches WHERE id IN (?, ?) ORDER BY status", [closed.batchId, active.batchId]);
    expect(batches.map((row) => row.status).sort()).toEqual(["ABORTED", "COMPLETED"]);
  }, 20_000);

  it("safely replaces already-empty recovery and consumes only the matching durable Web command", async () => {
    const agent = fixtureAgent("a2");
    const previous = "SYNC-EMPTY-1";
    await start(agent, previous, "2026-11-07", "2026-11-08");
    const empty = await sync.purgeFacilityUsage({
      facilityId: "f1", from: "2026-11-07", to: "2026-11-08", audit: { ...actor, requestId: randomUUID() },
    });
    expect(empty).toMatchObject({ deletedRows: 0, invalidatedBatches: 1 });
    const ref = "WEB-FIXTURE-001";
    await sql!.execute("UPDATE agents SET manual_sync_batch_ref=?, sync_requested_at='2026-10-01', sync_requested_from=?, sync_requested_to=? WHERE id='a2'",
      [ref, "2026-11-07", "2026-11-08"]);
    const input = { agent, batchRef: ref, mode: "MANUAL_RANGE" as const, rangeFrom: "2026-11-07",
      rangeTo: "2026-11-08", recordsRead: 1, supersedesBatchRef: previous };
    await expect(sync.startBatch({ ...input, rangeTo: "2026-11-07" })).rejects.toMatchObject({ code: "MANUAL_REQUEST_CHANGED" });
    const fresh = await sync.startBatch(input);
    expect(fresh.supersededBatchRef).toBe(previous);
    expect(await sync.startBatch(input)).toMatchObject({ batchId: fresh.batchId, resumed: true });
    await expect(sync.startBatch({ ...input, batchRef: "SYNC-NEW-ORPHAN", supersedesBatchRef: undefined,
      orphanSourceBatchRefs: [previous] })).rejects.toMatchObject({ code: "BATCH_INVALIDATED" });
    await sync.ingestIdempotentUsageChunk(chunk(agent, ref, { ...record, usageDate: "2026-11-08" }));
    await sync.completeBatch({ agent, batchId: fresh.batchId, batchRef: ref, status: "COMPLETED",
      recordsRead: 1, recordsSent: 1, lastVisitDate: "2026-11-08" });
    const [rows] = await sql!.query<mysql.RowDataPacket[]>("SELECT manual_sync_batch_ref FROM agents WHERE id='a2'");
    expect(rows[0].manual_sync_batch_ref).toBeNull();
    expect(await sync.startBatch(input)).toMatchObject({ alreadyCompleted: true, resumed: true });
  }, 20_000);

  it("serializes a purge against concurrent uploads and keeps an open historical request intact", async () => {
    const agent = fixtureAgent("a1");
    const batchRef = "SYNC-RACE-001";
    const onlyDay = { from: "2026-11-16", to: "2026-11-16" };
    await start(agent, batchRef, onlyDay.from, onlyDay.to);
    const purgeDay = () => sync.purgeFacilityUsage({
      facilityId: "f1", ...onlyDay, audit: { ...actor, requestId: randomUUID() },
    });
    await sql!.query(`INSERT INTO global_sync_backfill_requests
      (id, agent_id, facility_id, policy_revision, range_from, range_to, requested_by_user_id, reason, requested_at)
      VALUES ('fixture-backfill','a2','f1',1,'2026-11-16','2026-11-16','fixture-admin','Synthetic',NOW())`);
    await expect(purgeDay()).rejects.toMatchObject({ code: "HISTORICAL_BACKFILL_OPEN" });
    expect((await start(agent, batchRef, onlyDay.from, onlyDay.to)).resumed).toBe(true);
    await sql!.query("UPDATE global_sync_backfill_requests SET status='CANCELLED' WHERE id='fixture-backfill'");
    const upload = chunk(agent, batchRef, { ...record, visitNo: 616, usageDate: onlyDay.from });
    const [outcome, deletion] = await Promise.allSettled([sync.ingestIdempotentUsageChunk(upload), purgeDay()]);
    expect(deletion.status).toBe("fulfilled");
    if (outcome.status === "rejected") expect(outcome.reason).toMatchObject({ code: "BATCH_INVALIDATED" });
    const [facts] = await sql!.query<mysql.RowDataPacket[]>("SELECT COUNT(*) AS total FROM drug_usage WHERE facility_id='f1' AND usage_date='2026-11-16'");
    expect(facts[0].total).toBe(0);
    await expect(sync.ingestIdempotentUsageChunk(upload)).rejects.toMatchObject({ code: "BATCH_INVALIDATED" });
  }, 20_000);

  it("fences the old normal batch for a narrower command and still accepts v1.1.20 signed-upload semantics", async () => {
    const agent = fixtureAgent("a1");
    const old = "SYNC-WIDE-001";
    await start(agent, old, "2026-11-20", "2026-11-24");
    const ref = "SYNC-NARROW-001";
    const day = "2026-11-23";
    const newBatch = await sync.startBatch({ agent, batchRef: ref, mode: "MANUAL_RANGE",
      rangeFrom: day, rangeTo: day, recordsRead: 1, supersedesBatchRef: old });
    expect(newBatch.supersededBatchRef).toBe(old);
    await expect(start(agent, old, "2026-11-20", "2026-11-24")).rejects.toMatchObject({ code: "BATCH_INVALIDATED" });
    const oldClientUpload = chunk(agent, ref, { ...record, visitNo: 832, usageDate: day });
    expect(await sync.ingestIdempotentUsageChunk(oldClientUpload)).toMatchObject({ accepted: 1 });
    expect(await sync.ingestIdempotentUsageChunk(oldClientUpload)).toMatchObject({ accepted: 1 });
    expect(await sync.completeBatch({ agent, batchId: newBatch.batchId, batchRef: ref,
      status: "COMPLETED", recordsRead: 1, recordsSent: 1, lastVisitDate: day })).toEqual({ replayed: false });
  }, 20_000);

  it("does not let a facility surplus mask missing batch-owned facts on v1.1.22", async () => {
    const agent = fixtureAgent("a1");
    const other = fixtureAgent("a2");
    const day = "2026-11-26";
    await sql!.query("UPDATE agents SET version='1.1.22' WHERE id='a1'");
    await sql!.query("UPDATE agents SET version='1.1.21' WHERE id='a2'");
    const target = "SYNC-COVERAGE-1";
    const competing = "SYNC-COVERAGE-2";
    const wanted = { ...record, visitNo: 8320, usageDate: day };
    const surplus = { ...wanted, visitNo: 8321 };
    const first = await start(agent, target, day, day);
    await sync.ingestIdempotentUsageChunk(chunk(agent, target, wanted));
    const second = await start(other, competing, day, day);
    const body = { batchRef: competing, pcucode: other.expectedPcucode, sourceVersion: null, records: [wanted, surplus] };
    await sync.ingestIdempotentUsageChunk({ ...body, agent: other,
      chunkRef: `${competing}:000001`, payloadSha256: syncUploadPayloadSha256(body) });
    await expect(sync.completeBatch({ agent, batchId: first.batchId, batchRef: target,
      status: "COMPLETED", recordsRead: 1, recordsSent: 1, lastVisitDate: day }))
      .rejects.toMatchObject({ code: "SYNC_COMPLETION_CONFLICT" });
    const [targets] = await sql!.query<mysql.RowDataPacket[]>("SELECT status FROM sync_batches WHERE id=?", [first.batchId]);
    expect(targets[0].status).toBe("UPLOADING");
    await expect(sync.completeBatch({ agent: other, batchId: second.batchId, batchRef: competing,
      status: "COMPLETED", recordsRead: 1, recordsSent: 2, lastVisitDate: day })).resolves.toEqual({ replayed: false });

    const fresh = "SYNC-COVERAGE-3";
    const freshBatch = await sync.startBatch({ agent, batchRef: fresh, rangeFrom: day, rangeTo: day,
      mode: "MANUAL_RANGE", recordsRead: 0 });
    await sync.ingestIdempotentUsageChunk(chunk(agent, fresh, wanted));
    const completion = { agent, batchId: freshBatch.batchId, batchRef: fresh, status: "COMPLETED" as const,
      recordsRead: 0, recordsSent: 1, lastVisitDate: day };
    expect(await sync.completeBatch(completion)).toEqual({ replayed: false });
    expect(await sync.completeBatch(completion)).toEqual({ replayed: true });
  }, 20_000);

  it("keeps Verify separate from sync, coalesces requests, and rejects stale or premature acknowledgements", async () => {
    const { db } = await import("@/lib/db");
    const { agents } = await import("@/lib/db/schema");
    const { and, eq } = await import("drizzle-orm");
    const { legacyVerifyRequested } = await import("@/lib/agent-auth/verify");
    const { requestAgentVerification, verifyHeartbeatUpdate, verifyHeartbeatConfig } =
      await import("@/lib/services/verify-requests");
    const a = { id: "a1", facilityId: "f1" };
    const b = { id: "b1", facilityId: "f2" };
    const key = (agent: typeof a) => and(eq(agents.id, agent.id), eq(agents.facilityId, agent.facilityId));
    const read = async (agent: typeof a) => (await db.select({ pending: agents.verifyRequestedAt,
      lastSync: agents.lastSyncAt, heartbeat: agents.lastHeartbeatAt }).from(agents).where(key(agent)).limit(1))[0];
    const acknowledge = (at: Date, token?: string) => db.update(agents).set(verifyHeartbeatUpdate(at, token)).where(key(a));
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const issued = new Date("2026-12-11T10:00:00.250Z");
      vi.setSystemTime(issued);
      for (const fixture of [a, b]) await db.update(agents).set({ verifyRequestedAt: null, lastHeartbeatAt: null,
        lastSyncAt: null, capabilities: { verifyRequestAck: true } }).where(key(fixture));
      expect(await Promise.all([requestAgentVerification(a), requestAgentVerification(a), requestAgentVerification(b)]))
        .toEqual([true, true, true]);
      const token = (await read(a)).pending!.toISOString();
      expect(token).toBe("2026-12-11T10:00:00.000Z");
      await db.update(agents).set({ lastSyncAt: new Date("2026-12-11T10:01:00Z") }).where(key(a));
      const offline = new Date("2026-12-13T10:00:00.250Z");
      vi.setSystemTime(offline);
      const waiting = await read(a);
      expect(legacyVerifyRequested(waiting.pending, waiting.lastSync)).toBe(false);
      expect(verifyHeartbeatConfig({ supported: true, legacyRequested: false, pending: waiting.pending, now: offline }))
        .toEqual({ verifyRequested: true, verifyRequestId: token });
      expect(await requestAgentVerification(a)).toBe(true);
      expect((await read(a)).pending!.toISOString()).toBe(token);
      await acknowledge(offline, "2026-12-11T09:59:59.000Z");
      expect((await read(a)).pending!.toISOString()).toBe(token);
      await acknowledge(offline, token);
      expect((await read(a)).pending).toBeNull();
      expect((await read(b)).pending!.toISOString()).toBe(token);

      expect(await requestAgentVerification(a)).toBe(true);
      const next = (await read(a)).pending!.toISOString();
      expect(next).toBe("2026-12-13T10:00:01.000Z");
      await acknowledge(offline, next);
      await acknowledge(new Date("2026-12-12T10:00:00.000Z"), token);
      expect((await read(a)).heartbeat!.toISOString()).toBe("2026-12-13T10:00:00.000Z");
      await acknowledge(new Date(next), token);
      expect((await read(a)).pending!.toISOString()).toBe(next);
      await acknowledge(new Date(next), next);
      await acknowledge(new Date(next), next);
      expect((await read(a)).pending).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  }, 20_000);
});
