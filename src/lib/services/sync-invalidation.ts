import { and, eq, inArray } from "drizzle-orm";

import { AgentAuthError } from "@/lib/agent-auth/verify";
import type { db } from "@/lib/db";
import { facilities, globalSyncBackfillRequests } from "@/lib/db/schema";

export type SyncTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

export function assertBatchValid(batch: { invalidatedReason?: string | null }): void {
  if (batch.invalidatedReason) {
    throw new AgentAuthError(409, "BATCH_INVALIDATED", "Sync batch was invalidated; a fresh sync is required");
  }
}

export function assertUsageInsideBatch(
  batch: { rangeFrom?: string | null; rangeTo?: string | null },
  records: ReadonlyArray<{ usageDate: string }>,
): void {
  if (records.some(({ usageDate }) => /^\d{4}-\d{2}-\d{2}$/.test(usageDate) &&
      ((batch.rangeFrom && usageDate < batch.rangeFrom) || (batch.rangeTo && usageDate > batch.rangeTo)))) {
    throw new AgentAuthError(422, "RECORD_OUTSIDE_BATCH", "Upload contains usage outside the batch range");
  }
}

/** Serialize new work and destructive maintenance for the same facility. */
export async function lockSyncFacility(tx: SyncTransaction, facilityId: string): Promise<void> {
  const [facility] = await tx.select({ id: facilities.id }).from(facilities)
    .where(eq(facilities.id, facilityId)).limit(1).for("update");
  if (!facility) throw new AgentAuthError(404, "FACILITY_NOT_FOUND", "Facility no longer exists");
}

export async function assertNoOpenHistoricalWork(
  tx: SyncTransaction, facilityId: string, agentId?: string,
): Promise<void> {
  const [request] = await tx.select({ id: globalSyncBackfillRequests.id })
    .from(globalSyncBackfillRequests)
    .where(and(
      eq(globalSyncBackfillRequests.facilityId, facilityId),
      agentId ? eq(globalSyncBackfillRequests.agentId, agentId) : undefined,
      inArray(globalSyncBackfillRequests.status, ["REQUESTED", "IN_PROGRESS"]),
    )).limit(1).for("update");
  if (request) {
    throw new AgentAuthError(409, "HISTORICAL_BACKFILL_OPEN", "Historical backfill is still open");
  }
}
