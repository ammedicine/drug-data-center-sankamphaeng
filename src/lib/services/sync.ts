/**
 * Sync ingestion (PROJECT_SPEC sections 10-12, JHCIS_INTEGRATION sections 13, 22, 23).
 *
 * Guarantees:
 *  - idempotent: rows are keyed by drugUsageRecordKey and upserted
 *  - partial tolerance: one bad row is rejected, the batch still commits
 *  - facility-bound: facilityId always comes from the authenticated agent
 */
import {
  assertAgentSyncAllowed,
  assertAgentSyncAllowedForBatch,
  SyncPausedError,
} from "@/lib/agent-auth/sync-control";
import { and, count, eq, gte, lte, isNull, or, sql, type SQL } from "drizzle-orm";

import { db } from "@/lib/db";
import { withWriteConflictRetry } from "@/lib/db/retry";
import { isIneligibleSourceRow } from "@/lib/shared/ingest-rules";
import { invalidateUsageReports } from "./report-cache";
import {
  assertCurrentGlobalSyncStartDateRangeAllowed,
  assertCurrentGlobalSyncStartDateRecordsAllowed,
} from "./global-sync-enforcement";
import {
  idempotentUploadChunkProcessor,
  type UploadChunkDatabaseTransaction,
} from "./idempotent-upload-chunk";
import { assessSyncCompletion, assertBatchCoverage, requiresBatchCoverage } from "./sync-completion";
import { agents, auditLogs, drugUsage, drugs, globalSyncBackfillRequests, syncBatches, syncRejects, syncUploadReceipts } from "@/lib/db/schema";
import { newId } from "@/lib/ids";
import {
  drugUsageRecordKey,
  type DrugMasterRecord,
  type DrugUsageRecord,
  type SyncUploadResponse,
} from "@/lib/shared/canonical";
import { AgentAuthError, type AuthenticatedAgent } from "@/lib/agent-auth/verify";
import { assertBatchValid, assertNoOpenHistoricalWork, assertUsageInsideBatch, lockSyncFacility } from "./sync-invalidation";

/**
 * Rows per multi-row upsert sent to TiDB.
 *
 * Held equal to UPLOAD_CHUNK_SIZE so one uploaded chunk becomes one statement:
 * measured against the real TiDB Cloud instance, 500 averaged ~565ms per
 * upload request against ~663ms at 200 - the difference being TiDB round trips
 * rather than work, since the row count is identical. 500 rows of drug_usage
 * is roughly 150KB, far inside the packet and transaction limits.
 */
const UPSERT_CHUNK = 500;
/** Sanity bound: JHCIS visitdrug.unit is an int; anything wilder is bad data. */
const MAX_QUANTITY = 1_000_000;

export const UPLOAD_CHUNK_SIZE = 500;

interface ValidatedRecord {
  recordKey: string;
  facilityId: string;
  drugCode: string;
  drugNameSnapshot: string | null;
  drugType: string | null;
  visitNo: number;
  usageDate: string;
  quantity: string;
  unit: string | null;
  unitCode: string | null;
  clinic: string | null;
  visitMissing: boolean;
  sourcePcucode: string;
  sourceVersion: string | null;
  syncBatchId: string;
  agentId: string;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function validate(
  record: DrugUsageRecord,
  ctx: { agent: AuthenticatedAgent; batchId: string; pcucode: string; sourceVersion: string | null },
): { ok: true; value: ValidatedRecord } | { ok: false; reason: string; recordKey: string | null } {
  // The two conditions that make a source row permanently unstorable are
  // shared with the agent, which counts by them when it compares its months
  // against ours. If they ever disagree, a month that can never match is
  // repaired on every schedule for ever - which is exactly what happened.
  const drugCode = (record.drugCode ?? "").trim();
  const visitNo = Number(record.visitNo);
  if (isIneligibleSourceRow({ drugCode, visitNo })) {
    return {
      ok: false,
      reason: drugCode ? "visit_no ไม่ถูกต้อง" : "drug_code ว่าง",
      recordKey: null,
    };
  }

  const recordKey = drugUsageRecordKey({
    facilityId: ctx.agent.facilityId,
    pcucode: ctx.pcucode,
    visitNo,
    drugCode,
  });

  if (!ISO_DATE.test(record.usageDate ?? "")) {
    return { ok: false, reason: "usage_date ไม่ใช่รูปแบบ YYYY-MM-DD", recordKey };
  }
  const parsed = new Date(`${record.usageDate}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) {
    return { ok: false, reason: "usage_date ไม่ใช่วันที่ที่ถูกต้อง", recordKey };
  }
  if (parsed.getTime() > Date.now() + 86_400_000) {
    return { ok: false, reason: "usage_date เป็นวันที่ในอนาคต", recordKey };
  }

  const quantity = Number(record.quantity);
  if (!Number.isFinite(quantity)) {
    return { ok: false, reason: "quantity ไม่ใช่ตัวเลข", recordKey };
  }
  if (quantity < 0 || quantity > MAX_QUANTITY) {
    return { ok: false, reason: `quantity ผิดปกติ (${quantity})`, recordKey };
  }

  return {
    ok: true,
    value: {
      recordKey,
      facilityId: ctx.agent.facilityId,
      drugCode: drugCode.slice(0, 24),
      drugNameSnapshot: record.drugName?.trim().slice(0, 255) ?? null,
      drugType: record.drugType?.trim().slice(0, 2) ?? null,
      visitNo,
      usageDate: record.usageDate,
      quantity: quantity.toFixed(2),
      unit: record.unit?.trim().slice(0, 64) ?? null,
      unitCode: record.unitCode?.trim().slice(0, 15) ?? null,
      clinic: record.clinic?.trim().slice(0, 5) ?? null,
      visitMissing: record.visitMissing === true,
      sourcePcucode: ctx.pcucode,
      sourceVersion: ctx.sourceVersion,
      syncBatchId: ctx.batchId,
      agentId: ctx.agent.agentId,
    },
  };
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** Finds an existing batch for this agent, or creates it (start is idempotent). */
export async function startBatch(input: {
  agent: AuthenticatedAgent;
  batchRef: string;
  mode: "INITIAL" | "INCREMENTAL" | "MANUAL_RANGE" | "RETRY";
  rangeFrom: string | null;
  rangeTo: string | null;
  recordsRead: number;
  supersedesBatchRef?: string;
  checkOnly?: boolean;
  resumeExisting?: boolean;
  orphanSourceBatchRefs?: string[];
}): Promise<{ batchId: string; resumed: boolean; supersededBatchRef?: string; alreadyCompleted?: boolean }> {
  // Defence in depth. The route checks this too; this is the layer that
  // still holds if a future endpoint reaches the core without asking.
  await assertAgentSyncAllowed(input.agent.agentId);
  if (!input.checkOnly) {
    await assertCurrentGlobalSyncStartDateRangeAllowed(input);
  }
  return db.transaction(async (tx) => {
    await lockSyncFacility(tx, input.agent.facilityId);
    const find = async (ref: string) => (await tx
      .select({
        id: syncBatches.id, status: syncBatches.status,
        invalidatedReason: syncBatches.invalidatedReason,
        rangeFrom: syncBatches.rangeFrom, rangeTo: syncBatches.rangeTo,
      })
      .from(syncBatches)
      .where(and(eq(syncBatches.agentId, input.agent.agentId), eq(syncBatches.facilityId, input.agent.facilityId),
        eq(syncBatches.batchRef, ref)))
      .limit(1).for("update"))[0];
    const existing = await find(input.batchRef);
    if (existing) assertBatchValid(existing);
    if (input.checkOnly) {
      if (!existing) throw new AgentAuthError(404, "BATCH_NOT_FOUND", "Sync batch was not started");
      return { batchId: existing.id, resumed: true };
    }
    if (existing?.status === "COMPLETED" && input.batchRef.startsWith("WEB-") && !input.resumeExisting) {
      return { batchId: existing.id, resumed: true, alreadyCompleted: true };
    }
    for (const ref of input.orphanSourceBatchRefs ?? []) {
      const source = await find(ref);
      if (source) assertBatchValid(source);
    }
    if (!existing && input.batchRef.startsWith("WEB-")) {
      const [command] = await tx.select({
        ref: agents.manualSyncBatchRef, from: agents.syncRequestedFrom, to: agents.syncRequestedTo,
      }).from(agents).where(eq(agents.id, input.agent.agentId)).limit(1).for("update");
      if (command?.ref !== input.batchRef ||
          (command.from && (command.from !== input.rangeFrom || command.to !== input.rangeTo))) {
        throw new AgentAuthError(409, "MANUAL_REQUEST_CHANGED", "Web sync authorization is no longer current");
      }
    }
    if (input.supersedesBatchRef) {
      if (input.supersedesBatchRef === input.batchRef || !input.rangeFrom || !input.rangeTo) {
        throw new AgentAuthError(422, "INVALID_SUPERSESSION", "Replacement requires a fresh reference and exact range");
      }
      await assertNoOpenHistoricalWork(tx, input.agent.facilityId, input.agent.agentId);
      const old = await find(input.supersedesBatchRef);
      if (existing && (existing.rangeFrom !== input.rangeFrom || existing.rangeTo !== input.rangeTo)) {
        throw new AgentAuthError(409, "INVALID_SUPERSESSION", "Replacement batch range no longer matches");
      }
      if (old) {
        const [historical] = await tx.select({ id: globalSyncBackfillRequests.id })
          .from(globalSyncBackfillRequests).where(eq(globalSyncBackfillRequests.linkedBatchId, old.id)).limit(1);
        if (historical) {
          throw new AgentAuthError(409, "INVALID_SUPERSESSION", "An ordinary command cannot replace a historical batch");
        }
        if (!old.invalidatedReason) {
          await tx.update(syncBatches).set({
            invalidatedReason: "SUPERSEDED",
            ...(old.status === "STARTED" || old.status === "UPLOADING"
              ? { status: "ABORTED" as const, completedAt: new Date() } : {}),
          }).where(eq(syncBatches.id, old.id));
        }
      } else {
        // A late retry of an orphaned start cannot recreate the retired identity.
        await tx.insert(syncBatches).values({
          id: newId(), batchRef: input.supersedesBatchRef, agentId: input.agent.agentId,
          facilityId: input.agent.facilityId, mode: "RETRY", status: "ABORTED",
          rangeFrom: input.rangeFrom, rangeTo: input.rangeTo, startedAt: new Date(),
          completedAt: new Date(), invalidatedReason: "SUPERSEDED",
        });
      }
    }
    const supersession = input.supersedesBatchRef ? { supersededBatchRef: input.supersedesBatchRef } : {};
    if (existing) return { batchId: existing.id, resumed: true,
      alreadyCompleted: existing.status === "COMPLETED", ...supersession };
    const batchId = newId();
    await tx.insert(syncBatches).values({
      id: batchId, batchRef: input.batchRef, agentId: input.agent.agentId,
      facilityId: input.agent.facilityId, mode: input.mode, status: "STARTED",
      rangeFrom: input.rangeFrom, rangeTo: input.rangeTo,
      startedAt: new Date(), recordsRead: input.recordsRead,
    });
    await tx.update(agents).set({ status: "SYNCING", lastSyncAt: new Date() })
      .where(eq(agents.id, input.agent.agentId));
    return { batchId, resumed: false, ...supersession };
  });
}

/** Upserts drug master rows for the facility (names are versioned by usage rows). */
export async function upsertDrugMaster(
  agent: AuthenticatedAgent,
  records: DrugMasterRecord[],
  sourceVersion: string | null,
  options?: { transaction?: UploadChunkDatabaseTransaction },
): Promise<number> {
  if (!options?.transaction) await assertAgentSyncAllowed(agent.agentId);
  const writer = options?.transaction ?? db;
  // Same ordering argument as the usage upsert: this table's unique key is
  // (facility_id, drug_code), the facility is fixed for one request, so
  // ascending drug_code is ascending index order. Master uploads land at the
  // same moment as everyone else's, which is when contention happens.
  const rows = records
    .filter((r) => r.drugCode?.trim())
    .sort((a, b) => (a.drugCode.trim() < b.drugCode.trim() ? -1 : 1))
    .map((r) => ({
      facilityId: agent.facilityId,
      drugCode: r.drugCode.trim().slice(0, 24),
      drugName: (r.drugName ?? r.drugCode).trim().slice(0, 255),
      genericName: r.genericName?.trim().slice(0, 220) ?? null,
      drugType: r.drugType?.trim().slice(0, 2) ?? null,
      drugTypeSub: r.drugTypeSub?.trim().slice(0, 2) ?? null,
      drugFlag: r.drugFlag?.trim().slice(0, 1) ?? null,
      unitSell: r.unitSell?.trim().slice(0, 15) ?? null,
      unitSellName: r.unitSellName?.trim().slice(0, 64) ?? null,
      unitUsage: r.unitUsage?.trim().slice(0, 15) ?? null,
      unitUsageName: r.unitUsageName?.trim().slice(0, 64) ?? null,
      sourceVersion,
      syncedAt: new Date(),
    }));

  for (const part of chunk(rows, UPSERT_CHUNK)) {
    // Keyed by (facility_id, drug_code) and idempotent, so a lost lock race is
    // safe to run again - and the master upload lands at the same moment as
    // everyone else's usage rows, which is when races happen.
    const write = () =>
      writer
          .insert(drugs)
          .values(part)
          .onDuplicateKeyUpdate({
            set: {
              drugName: sql`VALUES(drug_name)`,
              genericName: sql`VALUES(generic_name)`,
              drugType: sql`VALUES(drug_type)`,
              drugTypeSub: sql`VALUES(drug_type_sub)`,
              drugFlag: sql`VALUES(drug_flag)`,
              unitSell: sql`VALUES(unit_sell)`,
              unitSellName: sql`VALUES(unit_sell_name)`,
              unitUsage: sql`VALUES(unit_usage)`,
              unitUsageName: sql`VALUES(unit_usage_name)`,
              sourceVersion: sql`VALUES(source_version)`,
              syncedAt: sql`VALUES(synced_at)`,
            },
          });
    if (options?.transaction) await write();
    else {
      await withWriteConflictRetry(
        {
          statement: "drugs upsert",
          agentId: agent.agentId,
          facilityId: agent.facilityId,
          rows: part.length,
        },
        write,
      );
    }
  }

  // drug_flag, names and units all show up in the reports, so a refreshed
  // master invalidates them just as new usage rows do.
  if (rows.length && !options?.transaction) invalidateUsageReports();

  return rows.length;
}

/** Validates and upserts a chunk of usage rows. Never throws on bad rows. */
export async function ingestUsageRecords(input: {
  agent: AuthenticatedAgent;
  batchId: string;
  pcucode: string;
  sourceVersion: string | null;
  records: DrugUsageRecord[];
  drugs?: DrugMasterRecord[];
}, options?: { transaction?: UploadChunkDatabaseTransaction }): Promise<SyncUploadResponse> {
  if (!options?.transaction) {
    await assertAgentSyncAllowed(input.agent.agentId);
    await assertCurrentGlobalSyncStartDateRecordsAllowed(input.records);
    const result = await db.transaction(async (tx) => {
      await lockSyncFacility(tx, input.agent.facilityId);
      const [batch] = await tx.select({
        status: syncBatches.status, invalidatedReason: syncBatches.invalidatedReason,
        rangeFrom: syncBatches.rangeFrom, rangeTo: syncBatches.rangeTo,
      }).from(syncBatches).where(and(
        eq(syncBatches.id, input.batchId), eq(syncBatches.agentId, input.agent.agentId),
        eq(syncBatches.facilityId, input.agent.facilityId),
      )).limit(1).for("update");
      if (!batch) throw new AgentAuthError(404, "BATCH_NOT_FOUND", "Sync batch was not started");
      assertBatchValid(batch);
      assertUsageInsideBatch(batch, input.records);
      await assertAgentSyncAllowed(input.agent.agentId);
      if (batch.status === "COMPLETED") throw new AgentAuthError(409, "BATCH_CLOSED", "Sync batch is already completed");
      if (input.drugs?.length) {
        await upsertDrugMaster(input.agent, input.drugs, input.sourceVersion, { transaction: tx });
      }
      return ingestUsageRecords(input, { transaction: tx });
    });
    if (result.accepted || input.drugs?.length) invalidateUsageReports();
    return result;
  }
  const writer = options?.transaction ?? db;
  const valid: ValidatedRecord[] = [];
  const rejects: Array<{ recordKey: string | null; reason: string }> = [];

  for (const record of input.records) {
    const result = validate(record, {
      agent: input.agent,
      batchId: input.batchId,
      pcucode: input.pcucode,
      sourceVersion: input.sourceVersion,
    });
    if (result.ok) valid.push(result.value);
    else rejects.push({ recordKey: result.recordKey, reason: result.reason });
  }

  // De-duplicate inside the chunk itself: MySQL cannot upsert the same key twice
  // in one statement deterministically.
  const byKey = new Map<string, ValidatedRecord>();
  for (const row of valid) byKey.set(row.recordKey, row);

  // Written in record_key order: the same rows, in the same sequence, every
  // time this chunk is delivered.
  //
  // The agent reads JHCIS by (visitdate, visitno, drugcode) and record_key is
  // a hash, so without this the keys arrive as an arbitrary permutation and a
  // re-sent chunk locks the unique index in a different order than it did the
  // first time. Sorting removes that variable and costs nothing at 500 rows.
  //
  // Measured honestly: it did NOT reduce the deadlock rate on the fifteen-agent
  // harness (15.3% before, 15.8% after - the same within noise). InnoDB named
  // the real contention as insert intention locks on the PRIMARY index, which
  // is ordered by the AUTO_INCREMENT id and so cannot be influenced from here.
  // The ordering stays because determinism is worth having on its own, not
  // because it fixed anything.
  const unique = [...byKey.values()].sort((a, b) => (a.recordKey < b.recordKey ? -1 : 1));

  for (const part of chunk(unique, UPSERT_CHUNK)) {
    // Upserting by record_key is idempotent, so running it a second time after
    // a lock race costs nothing and cannot double count.
    const write = () =>
      writer
          .insert(drugUsage)
          .values(part)
          .onDuplicateKeyUpdate({
            set: {
              drugNameSnapshot: sql`VALUES(drug_name_snapshot)`,
              drugType: sql`VALUES(drug_type)`,
              usageDate: sql`VALUES(usage_date)`,
              quantity: sql`VALUES(quantity)`,
              unit: sql`VALUES(unit)`,
              unitCode: sql`VALUES(unit_code)`,
              clinic: sql`VALUES(clinic)`,
              visitMissing: sql`VALUES(visit_missing)`,
              sourceVersion: sql`VALUES(source_version)`,
              syncBatchId: sql`VALUES(sync_batch_id)`,
              agentId: sql`VALUES(agent_id)`,
            },
          });
    if (options?.transaction) await write();
    else {
      await withWriteConflictRetry(
        {
          statement: "drug_usage upsert",
          agentId: input.agent.agentId,
          facilityId: input.agent.facilityId,
          rows: part.length,
        },
        write,
      );
    }
  }

  if (rejects.length) {
    await writer.insert(syncRejects).values(
      rejects.slice(0, 200).map((r) => ({
        batchId: input.batchId,
        facilityId: input.agent.facilityId,
        recordKey: r.recordKey,
        reason: r.reason.slice(0, 255),
      })),
    );
  }

  // Counters, so not idempotent on their own - but a statement that lost a
  // lock race was rolled back whole, so it applied nothing and running it
  // again adds each amount exactly once.
  const updateCounters = () =>
    writer
        .update(syncBatches)
        .set({
          status: "UPLOADING",
          recordsSent: sql`${syncBatches.recordsSent} + ${input.records.length}`,
          recordsAccepted: sql`${syncBatches.recordsAccepted} + ${unique.length}`,
          recordsRejected: sql`${syncBatches.recordsRejected} + ${rejects.length}`,
        })
        .where(eq(syncBatches.id, input.batchId));
  if (options?.transaction) await updateCounters();
  else {
    await withWriteConflictRetry(
      {
        statement: "sync_batches counters",
        agentId: input.agent.agentId,
        facilityId: input.agent.facilityId,
        rows: input.records.length,
      },
      updateCounters,
    );
  }

  // The reports are cached until new rows land. They just did.
  if (unique.length && !options?.transaction) invalidateUsageReports();

  return { accepted: unique.length, rejected: rejects.length, rejects: rejects.slice(0, 50) };
}

/** Receipt-capable path: facts, rejects, counters and the result commit together. */
export async function ingestIdempotentUsageChunk(input: {
  agent: AuthenticatedAgent;
  batchRef: string;
  chunkRef: string;
  payloadSha256: string;
  pcucode: string;
  sourceVersion: string | null;
  drugs?: DrugMasterRecord[];
  records: DrugUsageRecord[];
}): Promise<SyncUploadResponse> {
  const result = await idempotentUploadChunkProcessor.process(
    {
      agent: { agentId: input.agent.agentId, facilityId: input.agent.facilityId },
      batchRef: input.batchRef,
      chunkRef: input.chunkRef,
      payloadSha256: input.payloadSha256,
      records: input.records,
    },
    async (transaction, batchId) => {
      await assertAgentSyncAllowedForBatch(input.agent.agentId, input.batchRef);
      await assertCurrentGlobalSyncStartDateRecordsAllowed(input.records);
      if (input.drugs?.length) {
        await upsertDrugMaster(input.agent, input.drugs, input.sourceVersion, { transaction });
      }
      return ingestUsageRecords(
        {
          agent: input.agent,
          batchId,
          pcucode: input.pcucode,
          sourceVersion: input.sourceVersion,
          records: input.records,
        },
        { transaction },
      );
    },
  );
  if (result.accepted || input.drugs?.length) invalidateUsageReports();
  return result;
}

/** Closes the batch and advances the agent watermark on success. */
export async function completeBatch(input: {
  agent: AuthenticatedAgent;
  batchId: string;
  batchRef: string;
  status: "COMPLETED" | "FAILED" | "ABORTED";
  recordsRead: number;
  recordsSent: number;
  lastVisitDate: string | null;
  errorMessage?: string | null;
}): Promise<{ replayed: boolean }> {
  await assertAgentSyncAllowed(input.agent.agentId);
  const payload = {
    authenticatedAgentId: input.agent.agentId,
    authenticatedFacilityId: input.agent.facilityId,
    batchRef: input.batchRef,
    status: input.status,
    recordsRead: input.recordsRead,
    recordsSent: input.recordsSent,
    lastVisitDate: input.lastVisitDate,
    errorMessage: input.errorMessage ?? null,
  };
  return db.transaction(async (tx) => {
    await lockSyncFacility(tx, input.agent.facilityId);
    const selectBatch = () =>
      tx
        .select({
          id: syncBatches.id,
          agentId: syncBatches.agentId,
          facilityId: syncBatches.facilityId,
          batchRef: syncBatches.batchRef,
          status: syncBatches.status,
          rangeFrom: syncBatches.rangeFrom,
          rangeTo: syncBatches.rangeTo,
          completedAt: syncBatches.completedAt,
          recordsRead: syncBatches.recordsRead,
          recordsSent: syncBatches.recordsSent,
          recordsAccepted: syncBatches.recordsAccepted,
          recordsRejected: syncBatches.recordsRejected,
          errorMessage: syncBatches.errorMessage,
          invalidatedReason: syncBatches.invalidatedReason,
        })
        .from(syncBatches)
        .where(eq(syncBatches.id, input.batchId))
        .limit(1).for("update");
    const [batch] = await selectBatch();
    if (!batch) throw new Error("Sync batch was not started");
    assertBatchValid(batch);
    const [currentAgent] = await tx.select({ manualRef: agents.manualSyncBatchRef, version: agents.version,
      control: agents.syncControlState, pauseReason: agents.pauseReason })
      .from(agents).where(eq(agents.id, input.agent.agentId)).limit(1).for("update");
    if (currentAgent?.control === "PAUSED") throw new SyncPausedError(currentAgent.pauseReason);
    const completion = assessSyncCompletion(batch, payload);
    if (completion.replay) return { replayed: true };
    if (input.status === "COMPLETED" && requiresBatchCoverage(currentAgent?.version ?? null)) {
      const receipts = await tx.select({
        chunkRef: syncUploadReceipts.chunkRef, payloadSha256: syncUploadReceipts.payloadSha256,
        status: syncUploadReceipts.status, accepted: syncUploadReceipts.acceptedCount,
        rejected: syncUploadReceipts.rejectedCount,
      }).from(syncUploadReceipts).where(and(eq(syncUploadReceipts.batchId, batch.id),
        eq(syncUploadReceipts.agentId, input.agent.agentId)))
        .orderBy(syncUploadReceipts.chunkRef).limit(Math.ceil(batch.recordsSent / UPLOAD_CHUNK_SIZE) + 1);
      // These facts were written in the same transaction as each receipt. A
      // surplus from other batches cannot make up for a missing fact here.
      const [facts] = await tx.select({ rows: count() }).from(drugUsage).where(and(
        eq(drugUsage.syncBatchId, batch.id), eq(drugUsage.facilityId, batch.facilityId),
        ...(batch.rangeFrom ? [gte(drugUsage.usageDate, batch.rangeFrom)] : []),
        ...(batch.rangeTo ? [lte(drugUsage.usageDate, batch.rangeTo)] : []),
      ));
      assertBatchCoverage({ batchRef: batch.batchRef, sent: batch.recordsSent,
        accepted: batch.recordsAccepted, rejected: batch.recordsRejected,
        ownedFacts: facts.rows, chunkSize: UPLOAD_CHUNK_SIZE, receipts });
    }
    const servedManual = currentAgent?.manualRef === batch.batchRef;
    const servedRequest = !currentAgent?.manualRef && Boolean(
      input.agent.syncRequestedFrom &&
        batch.rangeFrom === input.agent.syncRequestedFrom &&
        batch.rangeTo === input.agent.syncRequestedTo,
    );

    const claimed = await tx
      .update(syncBatches)
      .set({
        status: input.status,
        completedAt: new Date(),
        recordsRead: input.recordsRead,
        errorMessage: input.errorMessage?.slice(0, 2000) ?? null,
      })
      .where(and(eq(syncBatches.id, input.batchId), eq(syncBatches.status, batch.status)));
    const claimedRows = Number(
      (claimed as unknown as [{ affectedRows?: number } | undefined])?.[0]?.affectedRows ?? 0,
    );
    if (claimedRows === 0) {
      const [latest] = await selectBatch();
      if (!latest) throw new Error("Sync batch disappeared during completion");
      const raced = assessSyncCompletion(latest, payload);
      if (raced.replay) return { replayed: true };
      throw new Error("Sync batch changed during completion");
    }

  if (input.status === "COMPLETED") {
    await tx
      .update(agents)
      .set({
        status: "ONLINE",
        lastSuccessfulSyncAt: new Date(),
        lastSyncAt: new Date(),
        syncCount: sql`${agents.syncCount} + 1`,
        lastError: null,
        // Forward only. A manual back-fill of an old period reports an older
        // last visit date than the watermark already holds, and writing it
        // straight in would tell the agent it has nothing since - so every
        // request to re-read one week in July would drag the whole autumn back
        // through the pipe. Purging is the only thing that moves this
        // backwards, and it does so deliberately.
        // Forward only, and never past today.
        //
        // GREATEST alone made this a ratchet in one direction, which is right
        // for a manual back-fill reporting an older date - but it also meant a
        // single future value could never be corrected. 05957 arrived here
        // with 2026-09-30 while the newest dispensing row was the 10th,
        // written by an agent repairing the current month, and a watermark in
        // the future is a claim to have verified days that have not happened.
        //
        // LEAST against the server's own date puts a ceiling on what an agent
        // can assert. The agent clamps too; this is the half that does not
        // depend on which version the agent is running.
        ...(input.lastVisitDate
          ? {
              lastSyncedVisitDate: sql`LEAST(
                GREATEST(COALESCE(${agents.lastSyncedVisitDate}, '1900-01-01'), ${input.lastVisitDate}),
                UTC_DATE()
              )`,
            }
          : {}),
        // Clear the requested window only when this batch is the one that read
        // it. Clearing on any successful sync let an unrelated run - the one
        // the agent starts the moment it launches - throw away a request that
        // had not been carried out yet.
        ...(servedManual ? { syncRequestedAt: null, syncRequestedFrom: null, syncRequestedTo: null, manualSyncBatchRef: null }
          : servedRequest ? { syncRequestedFrom: null, syncRequestedTo: null } : {}),
      })
      .where(eq(agents.id, input.agent.agentId));
  } else {
    await tx
      .update(agents)
      .set({
        status: "ERROR",
        failedCount: sql`${agents.failedCount} + 1`,
        lastError: input.errorMessage?.slice(0, 2000) ?? "Sync failed",
        lastErrorAt: new Date(),
      })
      .where(eq(agents.id, input.agent.agentId));
  }
    return { replayed: false };
  });
}

/* ------------------------------------------------------- clearing data */

export interface PurgeRequest {
  facilityId: string;
  /** null = every service date on record */
  from: string | null;
  to: string | null;
}

export interface PurgeResult {
  deletedRows: number;
  invalidatedBatches: number;
  /** what the agent will re-read from on its next run, null = everything */
  watermarkResetTo: string | null;
}

function purgeWhere(request: PurgeRequest): SQL {
  const parts: SQL[] = [eq(drugUsage.facilityId, request.facilityId)];
  if (request.from) parts.push(gte(drugUsage.usageDate, request.from));
  if (request.to) parts.push(lte(drugUsage.usageDate, request.to));
  return and(...parts) as SQL;
}

/**
 * Deletes dispensing records for one สถานบริการ, optionally limited to a range
 * of service dates.
 *
 * The agent's watermark has to move with the data. It records the latest
 * visit_date already ingested and an incremental run starts from there, so
 * deleting rows without touching it leaves a hole that no future sync will
 * ever fill - the agent believes that window is done. After a purge the
 * watermark is pulled back to just before the deleted range (or cleared
 * entirely, which makes the next run a full re-read), so the data can be
 * brought back simply by syncing again.
 *
 * Batch history and the drug master are deliberately left alone: the first is
 * the record of what happened, and the second is shared reference data whose
 * loss would cost every remaining row its category, unit and status.
 */
export async function purgeFacilityUsage(request: PurgeRequest & {
  audit: { requestId: string; actorId: string; actorLabel: string; ip: string | null };
}): Promise<PurgeResult> {
  const watermark = request.from ? previousDay(request.from) : null;
  const result = await db.transaction(async (tx) => {
    await lockSyncFacility(tx, request.facilityId);
    const [previous] = await tx.select({ metadata: auditLogs.metadata }).from(auditLogs).where(and(
      eq(auditLogs.facilityId, request.facilityId), eq(auditLogs.action, "FACILITY_DATA_PURGE"),
      eq(auditLogs.actorId, request.audit.actorId),
      sql`JSON_UNQUOTE(JSON_EXTRACT(${auditLogs.metadata}, '$.requestId')) = ${request.audit.requestId}`,
    )).limit(1).for("update");
    if (previous) {
      const metadata = previous.metadata as PurgeResult & { from: string | null; to: string | null };
      if (metadata.from !== request.from || metadata.to !== request.to) {
        throw new AgentAuthError(409, "PURGE_REQUEST_CHANGED", "Purge retry must use the original scope");
      }
      return { deletedRows: metadata.deletedRows, invalidatedBatches: metadata.invalidatedBatches,
        watermarkResetTo: metadata.watermarkResetTo };
    }
    await assertNoOpenHistoricalWork(tx, request.facilityId);
    const matchesWindow = and(
      request.from ? or(isNull(syncBatches.rangeTo), gte(syncBatches.rangeTo, request.from)) : undefined,
      request.to ? or(isNull(syncBatches.rangeFrom), lte(syncBatches.rangeFrom, request.to)) : undefined,
    );
    const [invalidated] = await tx.update(syncBatches).set({ invalidatedReason: "PURGED" }).where(and(
      eq(syncBatches.facilityId, request.facilityId), isNull(syncBatches.invalidatedReason),
      matchesWindow ? or(matchesWindow, sql`EXISTS (
        SELECT 1 FROM ${drugUsage} WHERE ${drugUsage.syncBatchId} = ${syncBatches.id} AND ${purgeWhere(request)}
      )`) : undefined,
    ));
    await tx.update(syncBatches).set({ status: "ABORTED", completedAt: new Date() }).where(and(
      eq(syncBatches.facilityId, request.facilityId), eq(syncBatches.invalidatedReason, "PURGED"),
      or(eq(syncBatches.status, "STARTED"), eq(syncBatches.status, "UPLOADING")),
    ));
    const [deleted] = await tx.delete(drugUsage).where(purgeWhere(request));
    await tx.update(agents).set({
      lastSyncedVisitDate: watermark ? sql`LEAST(${agents.lastSyncedVisitDate}, ${watermark})` : null,
    }).where(eq(agents.facilityId, request.facilityId));
    await tx.update(agents).set({
      manualSyncBatchRef: null, syncRequestedAt: null, syncRequestedFrom: null, syncRequestedTo: null,
    }).where(and(eq(agents.facilityId, request.facilityId), sql`EXISTS (
      SELECT 1 FROM ${syncBatches} WHERE ${syncBatches.agentId} = ${agents.id}
      AND ${syncBatches.batchRef} = ${agents.manualSyncBatchRef}
      AND ${syncBatches.invalidatedReason} IS NOT NULL
    )`));
    const outcome = { deletedRows: deleted.affectedRows, invalidatedBatches: invalidated.affectedRows, watermarkResetTo: watermark };
    await tx.insert(auditLogs).values({
      actorType: "USER", actorId: request.audit.actorId, actorLabel: request.audit.actorLabel,
      ip: request.audit.ip, action: "FACILITY_DATA_PURGE", resource: "drug_usage",
      resourceId: request.facilityId, facilityId: request.facilityId,
      metadata: { ...outcome, from: request.from, to: request.to, requestId: request.audit.requestId },
    });
    return outcome;
  });
  invalidateUsageReports();
  return result;
}

function previousDay(date: string): string {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() - 1);
  return value.toISOString().slice(0, 10);
}
