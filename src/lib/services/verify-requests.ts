import { and, eq, sql } from "drizzle-orm";

import { db } from "@/lib/db";
import { agents } from "@/lib/db/schema";
import { parseCapabilities } from "@/lib/shared/agent-build";
import { legacyVerifyRequested } from "@/lib/agent-auth/verify";

const SECOND_MS = 1000;

function mysqlTime(date: Date): string {
  return date.toISOString().slice(0, 19).replace("T", " ");
}

/**
 * DATETIME has second precision. Allocate under the Agent row lock and
 * reserve a second after its last heartbeat to prevent same-second reuse
 * after an acknowledgement clears the field.
 */
export async function requestAgentVerification(agent: { id: string; facilityId: string }): Promise<boolean> {
  const scope = and(eq(agents.id, agent.id), eq(agents.facilityId, agent.facilityId));
  return db.transaction(async (tx) => {
    const [current] = await tx.select({
      status: agents.status, pending: agents.verifyRequestedAt, heartbeat: agents.lastHeartbeatAt,
      lastSync: agents.lastSyncAt, capabilities: agents.capabilities,
    }).from(agents).where(scope).limit(1).for("update");
    if (!current || current.status === "DISABLED") return false;

    const now = Date.now();
    const pending = current.pending?.getTime();
    if (pending !== undefined && (parseCapabilities(current.capabilities).verifyRequestAck ||
      legacyVerifyRequested(current.pending, current.lastSync))) {
      return true;
    }

    const next = Math.max(
      Math.floor(now / SECOND_MS) * SECOND_MS,
      current.heartbeat ? current.heartbeat.getTime() + SECOND_MS : 0,
      pending === undefined ? 0 : pending + SECOND_MS,
    );
    await tx.update(agents).set({ verifyRequestedAt: new Date(next) }).where(scope);
    return true;
  });
}

/** The timestamp recorded while clearing a request must never move backward. */
export function verifyHeartbeatUpdate(now: Date, acknowledgedRequestId?: string) {
  const heartbeat = mysqlTime(now);
  const acknowledged = acknowledgedRequestId?.slice(0, 19).replace("T", " ");
  return {
    lastHeartbeatAt: sql`GREATEST(COALESCE(${agents.lastHeartbeatAt}, ${heartbeat}), ${heartbeat})`,
    ...(acknowledged ? {
      verifyRequestedAt: sql`CASE WHEN ${agents.verifyRequestedAt} = ${acknowledged}
        AND ${agents.verifyRequestedAt} <= ${heartbeat} THEN NULL ELSE ${agents.verifyRequestedAt} END`,
    } : {}),
  };
}

export function verifyHeartbeatConfig(input: {
  supported: boolean;
  legacyRequested: boolean;
  pending?: Date | null;
  now: Date;
  acknowledged?: string;
}): { verifyRequested: boolean; verifyRequestId?: string | null } {
  if (!input.supported) return { verifyRequested: input.legacyRequested };
  const ready = input.pending && input.pending <= input.now ? input.pending.toISOString() : null;
  // Even if Central's clock moved back, an unconsumed acknowledgement must
  // remain visible to the Agent until it can be applied or becomes obsolete.
  const pendingId = input.pending?.toISOString() ?? null;
  const unreadAcknowledgement = input.acknowledged === pendingId ? pendingId : null;
  return { verifyRequested: ready !== null, verifyRequestId: ready ?? unreadAcknowledgement };
}
