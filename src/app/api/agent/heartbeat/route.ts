import { and, eq, sql } from "drizzle-orm";
import { NextResponse } from "next/server";

import {
  heartbeatSchema,
  phaseEQueueTelemetryUpdate,
} from "@/lib/agent-auth/heartbeat-schema";
import { withAgent } from "@/lib/agent-auth/route";
import { assertPcucodeMatches } from "@/lib/agent-auth/verify";
import { db } from "@/lib/db";
import { agents } from "@/lib/db/schema";
import { UPLOAD_CHUNK_SIZE } from "@/lib/services/sync";
import {
  applyAgentUpdateReport,
  deliverUpdateCommand,
  openCommandsFor,
} from "@/lib/services/update-commands";
import {
  buildGlobalSyncStartDateHeartbeatConfig,
  globalSyncStartDateAcknowledgementService,
  globalSyncStartDatePolicyService,
} from "@/lib/services/global-sync-policy";
import { parseBuildId, parseCapabilities } from "@/lib/shared/agent-build";
import { globalSyncBackfillService } from "@/lib/services/global-sync-backfill";
import { verifyHeartbeatConfig, verifyHeartbeatUpdate } from "@/lib/services/verify-requests";
import { agentDiagnosticsEnabled, receiveDiagnosticsHeartbeat } from "@/lib/services/agent-diagnostics";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/agent/heartbeat
 * Liveness plus the JHCIS compatibility report. Never carries patient data and
 * never carries JHCIS credentials.
 */
export const POST = withAgent(heartbeatSchema, async ({ agent, body }) => {
  // A heartbeat from an agent whose JHCISDB reports a different pcucode means a
  // misconfigured or swapped installation - refuse it loudly.
  if (body.pcucode) assertPcucodeMatches(agent, body.pcucode);

  const now = new Date();
  const globalSyncStartDatePolicy = await globalSyncStartDatePolicyService.get();
  // Validated rather than trusted: this string is shown on an operator's
  // screen, and a field the agent controls should never be able to carry
  // markup or anything longer than a commit hash.
  const buildId = parseBuildId(body.buildId);
  const capabilities = parseCapabilities(body.capabilities);
  const verifyAcknowledgement = capabilities.verifyRequestAck ? body.verifyAcknowledgedRequestId : undefined;
  await db
    .update(agents)
    .set({
      status: body.status,
      version: body.agentVersion,
      hostname: body.hostname,
      installationId: body.installationId,
      ...verifyHeartbeatUpdate(now, verifyAcknowledgement),
      jhcisPcucode: body.pcucode ?? agent.expectedPcucode,
      mysqlVersion: body.mysqlVersion ?? null,
      jhcisVersion: body.jhcisVersion ?? null,
      ...(body.schemaReport ? { schemaReport: body.schemaReport } : {}),
      // The agent reports its own link to JHCIS; Central had been reading this
      // and throwing it away, which left the web unable to say whether a quiet
      // agent was offline or simply unable to reach its database.
      jhcisConnected: body.jhcisConnected,
      lastJhcisCheckAt: now,
      pendingBatches: body.pendingBatches ?? 0,
      ...phaseEQueueTelemetryUpdate(body.queueTelemetry, now),
      // A run that finished, whatever it found. "Sync now" is satisfied by
      // comparing the request against this, and it used to be stamped only
      // when a batch was opened - so a run that found nothing left the
      // request outstanding and every heartbeat started it again.
      ...(body.syncRanAt ? { lastSyncAt: new Date(body.syncRanAt) } : {}),
      // Only overwrite what the agent could actually determine, so a heartbeat
      // sent while the network is confused does not erase a known-good card.
      ...(body.network?.macAddress ? { macAddress: body.network.macAddress } : {}),
      ...(body.network?.ipAddress ? { ipAddress: body.network.ipAddress } : {}),
      ...(body.network?.interfaceName ? { networkInterface: body.network.interfaceName } : {}),
      // An agent-reported error, and its removal.
      //
      // Only setting it was half a rule: nothing ever cleared it, so a refusal
      // that was correct - a MANUAL_RANGE starting before the collection floor,
      // which is a person choosing the wrong date, not a fault - stayed on the
      // สถานบริการ's card for ever, and a genuinely broken agent looked exactly
      // like a healthy one that had been asked something silly last week.
      //
      // A heartbeat that reports no error is the agent saying it has nothing
      // wrong right now, so the stale text goes. A heartbeat carrying status
      // ERROR is never treated as healthy even if the message is missing, so
      // an active fault is never hidden. lastErrorAt is left as it was: when
      // the last error happened is history, and history is not rewritten.
      ...(body.lastError
        ? { lastError: body.lastError, lastErrorAt: now }
        : body.status === "ERROR"
          ? {}
          : { lastError: null }),

      // A watermark that has run ahead of real time is corrected here, on the
      // one request every agent makes whatever version it is running.
      //
      // It has to be the centre that does this. An agent only moves this value
      // by completing a batch, and an agent with nothing new to send opens no
      // batch - so a สถานบริการ sitting quietly with a future watermark could
      // never repair it, and would collect nothing until the calendar caught
      // up. 05957 is in exactly that state right now, on v1.1.7, which cannot
      // be taught anything new.
      //
      // CASE rather than LEAST because LEAST(NULL, date) is NULL in MySQL and
      // a NULL watermark is meaningful: it is what a deliberate purge leaves
      // behind, and it must keep meaning "recollect from syncStartDate".
      // Idempotent - once the value is at or below today this rewrites it to
      // itself - and it touches nothing but sync-derived state.
      lastSyncedVisitDate: sql`CASE
        WHEN ${agents.lastSyncedVisitDate} > UTC_DATE() THEN UTC_DATE()
        ELSE ${agents.lastSyncedVisitDate}
      END`,

      // Build identity and capabilities, written only when the agent actually
      // sent them. An older agent must not blank out what a newer one
      // reported before an unlucky downgrade, and "absent" is not "false".
      ...(buildId ? { buildId } : {}),
      ...(body.capabilities ? { capabilities } : {}),
      ...(body.syncStartDate ? { syncStartDate: body.syncStartDate } : {}),

      // The acknowledgement. This is reporting only - it never decides
      // anything. What the centre will accept is decided by
      // syncControlState, which no agent can write.
      ...(body.effectiveSyncState ? { effectiveSyncState: body.effectiveSyncState } : {}),
      ...(body.appliedControlRevision !== undefined && body.appliedControlRevision !== null
        ? { appliedControlRevision: body.appliedControlRevision, controlAppliedAt: now }
        : {}),
    })
    .where(eq(agents.id, agent.agentId));

  if (
    body.appliedGlobalSyncStartDateRevision !== undefined &&
    body.appliedGlobalSyncStartDateRevision !== null
  ) {
    await globalSyncStartDateAcknowledgementService.record({
      authenticatedAgentId: agent.agentId,
      reportedRevision: body.appliedGlobalSyncStartDateRevision,
      policy: globalSyncStartDatePolicy,
      appliedAt: now,
    });
  }

  const historicalBackfillReportAccepted = body.historicalBackfillReport
    ? await globalSyncBackfillService.recordCoverage({
        ...body.historicalBackfillReport,
        authenticatedAgentId: agent.agentId,
      })
    : false;
  const historicalBackfill = await globalSyncBackfillService.deliverForAgent(agent.agentId);

  // The update channel. The agent's report is applied first, so a SUCCESS it
  // sends on the heartbeat after an install closes the command before the
  // same request could hand the command back out again. Delivery is only
  // offered to a client that says it can act on one.
  //
  // Cost: one indexed read per heartbeat for a client that can act on
  // commands, nothing at all for one that cannot, and writes only when a
  // state actually changes.
  let updateCommand = null;
  if (capabilities.remoteUpdate) {
    const open = await openCommandsFor(agent.agentId);
    const stillOpen = await applyAgentUpdateReport({
      agentId: agent.agentId,
      runningVersion: body.agentVersion,
      report: body.update ?? null,
      open,
    });
    updateCommand = await deliverUpdateCommand({
      agentId: agent.agentId,
      capabilities: body.capabilities ?? null,
      open: stillOpen,
    });
  }

  // The signed acknowledgement may have raced another request. Return the
  // actual remaining request only on the acknowledgement path.
  let verifyPending = agent.verifyRequestedAt;
  if (verifyAcknowledgement) {
    const [current] = await db.select({ pending: agents.verifyRequestedAt }).from(agents)
      .where(and(eq(agents.id, agent.agentId), eq(agents.facilityId, agent.facilityId))).limit(1);
    verifyPending = current?.pending;
  }

  const diagnosticsCommand = agentDiagnosticsEnabled() && capabilities.remoteDiagnostics
    ? await receiveDiagnosticsHeartbeat({
        agentId: agent.agentId, version: body.agentVersion, capabilities: body.capabilities,
        report: body.diagnostics, now: new Date(),
      }).catch(() => {
        console.warn("[agent-diagnostics] heartbeat operation unavailable");
        return undefined;
      })
    : undefined;

  return NextResponse.json({
    ok: true,
    serverTime: now.toISOString(),
    config: {
      facilityId: agent.facilityId,
      facilityCode: agent.facilityCode,
      facilityName: agent.facilityName,
      expectedPcucode: agent.expectedPcucode,
      syncIntervalMinutes: agent.syncIntervalMinutes,
      reprocessDays: agent.reprocessDays,
      lastSyncedVisitDate: agent.lastSyncedVisitDate,
      uploadChunkSize: UPLOAD_CHUNK_SIZE,
      disabled: agent.disabled,
      syncRequested: agent.syncRequested,
      syncRequestedFrom: agent.syncRequestedFrom,
      syncRequestedTo: agent.syncRequestedTo,
      manualSyncBatchRef: agent.manualSyncBatchRef,
      ...verifyHeartbeatConfig({ supported: capabilities.verifyRequestAck === true,
        legacyRequested: agent.verifyRequested, pending: verifyPending, now, acknowledged: verifyAcknowledgement }),
      // The instruction, on the channel the agent already calls on. Nothing
      // reaches into the clinic's LAN; the agent asks, and this is the answer.
      syncControlState: agent.syncControlState,
      controlRevision: agent.controlRevision,
      pauseReason: agent.pauseReason,
      ...buildGlobalSyncStartDateHeartbeatConfig(globalSyncStartDatePolicy),
      historicalBackfill,
      historicalBackfillReportAccepted,
      // A remote update, if one is owed and a rollout slot was free. Null is
      // the ordinary answer. Older agents never read this key.
      updateCommand,
      ...(diagnosticsCommand !== undefined ? { diagnosticsCommand } : {}),
    },
  });
});
