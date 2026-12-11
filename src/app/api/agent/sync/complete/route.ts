import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

import { apiError, withAgent } from "@/lib/agent-auth/route";
import { assertAgentSyncAllowed } from "@/lib/agent-auth/sync-control";
import { db } from "@/lib/db";
import { syncBatches } from "@/lib/db/schema";
import { writeAudit } from "@/lib/services/audit";
import { completeBatch } from "@/lib/services/sync";
import { globalSyncBackfillService } from "@/lib/services/global-sync-backfill";
import { assertBatchValid } from "@/lib/services/sync-invalidation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const schema = z.object({
  batchRef: z.string().min(5).max(40),
  status: z.enum(["COMPLETED", "FAILED", "ABORTED"]),
  recordsRead: z.number().int().min(0),
  recordsSent: z.number().int().min(0),
  lastVisitDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .nullable(),
  errorMessage: z.string().max(2000).nullable().optional(),
  historicalBackfill: z.object({
    requestId: z.string().min(1).max(30),
    policyRevision: z.number().int().min(1),
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    batchRef: z.string().min(5).max(40),
    reconciliationExpected: z.number().int().min(0),
    reconciliationCentral: z.number().int().min(0),
    reconciliationGap: z.number().int().min(0),
    retryable: z.boolean().optional(),
  }).optional(),
});

/**
 * POST /api/agent/sync/complete
 * Closes the batch and, on success, advances the incremental watermark that the
 * agent will resume from.
 */
export const POST = withAgent(schema, async ({ agent, body }) => {
  // Completing is a mutation too - it moves the watermark, which is the
  // one number that decides what an agent may skip in future.
  if (!body.historicalBackfill) await assertAgentSyncAllowed(agent.agentId);
  const [batch] = await db
    .select({ id: syncBatches.id, invalidatedReason: syncBatches.invalidatedReason })
    .from(syncBatches)
    .where(and(eq(syncBatches.agentId, agent.agentId), eq(syncBatches.batchRef, body.batchRef)))
    .limit(1);

  if (!batch) return apiError(404, "BATCH_NOT_FOUND", "Sync batch was not started");
  assertBatchValid(batch);

  const historical = body.historicalBackfill;
  if (historical) {
    if (historical.batchRef !== body.batchRef) throw new Error("Historical batch mismatch");
    if (body.status === "COMPLETED") {
      await globalSyncBackfillService.complete({
        agent, ...historical, recordsRead: body.recordsRead, recordsSent: body.recordsSent,
      });
    } else {
      await globalSyncBackfillService.reportTerminalFailure({
        agent,
        requestId: historical.requestId,
        policyRevision: historical.policyRevision,
        from: historical.from,
        to: historical.to,
        batchRef: historical.batchRef,
        errorMessage: body.errorMessage ?? "Historical backfill failed",
        retryable: historical.retryable ?? false,
      });
    }
  } else {
    const completion = await completeBatch({
      agent,
      batchId: batch.id,
      batchRef: body.batchRef,
      status: body.status,
      recordsRead: body.recordsRead,
      recordsSent: body.recordsSent,
      lastVisitDate: body.lastVisitDate,
      errorMessage: body.errorMessage ?? null,
    });
    if (completion.replayed) return NextResponse.json({ ok: true, replayed: true });
  }

  if (!historical) await writeAudit({
    actorType: "AGENT",
    actorId: agent.agentId,
    actorLabel: agent.agentName,
    action: body.status === "COMPLETED" ? "SYNC_COMPLETE" : "SYNC_FAILED",
    resource: "sync_batch",
    resourceId: batch.id,
    facilityId: agent.facilityId,
    metadata: {
      batchRef: body.batchRef,
      recordsRead: body.recordsRead,
      recordsSent: body.recordsSent,
      lastVisitDate: body.lastVisitDate,
    },
  });

  return NextResponse.json({ ok: true });
});
