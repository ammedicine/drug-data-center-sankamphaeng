import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { and, eq, gt, isNull, lte } from "drizzle-orm";

import { diagnosticsEntries } from "@/lib/agent-auth/diagnostics-schema";
import { db } from "@/lib/db";
import { agentDiagnosticsRequests as requests, agents, auditLogs } from "@/lib/db/schema";
import { parseCapabilities } from "@/lib/shared/agent-build";
import {
  DIAGNOSTICS_TTL_MS, isDiagnosticsLineLimit, type DiagnosticsCommand, type DiagnosticsLine,
  type DiagnosticsLineLimit, type DiagnosticsReport, type DiagnosticsView,
} from "@/lib/shared/agent-diagnostics";
import { compareVersions } from "@/lib/shared/version";

export function supportsDiagnostics(version: string | null | undefined, capabilities: unknown) {
  return (compareVersions(version, "1.1.23") ?? -1) >= 0 && parseCapabilities(capabilities).remoteDiagnostics === true;
}

export function agentDiagnosticsEnabled() {
  return process.env.AGENT_DIAGNOSTICS_ENABLED === "true" && (process.env.AUTH_SECRET?.length ?? 0) >= 32;
}

export class DiagnosticsError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code);
  }
}

function encryptionKey(agentId: string, requestId: string) {
  const secret = process.env.AUTH_SECRET;
  if (!secret) throw new Error("Diagnostics encryption unavailable");
  return createHmac("sha256", secret).update(`agent-diagnostics:v1:${agentId}:${requestId}`).digest();
}

function seal(agentId: string, requestId: string, entries: DiagnosticsLine[]) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(agentId, requestId), iv);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(entries), "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64");
}

function unseal(agentId: string, requestId: string, value: string) {
  const blob = Buffer.from(value, "base64");
  const cipher = createDecipheriv("aes-256-gcm", encryptionKey(agentId, requestId), blob.subarray(0, 12));
  cipher.setAuthTag(blob.subarray(12, 28));
  const plaintext = Buffer.concat([cipher.update(blob.subarray(28)), cipher.final()]);
  return diagnosticsEntries.parse(JSON.parse(plaintext.toString("utf8")));
}

export async function requestDiagnostics(agentId: string, userId: string, lines: DiagnosticsLineLimit, now = new Date()) {
  const requestId = randomBytes(16).toString("hex");
  const expiresAt = new Date(now.getTime() + DIAGNOSTICS_TTL_MS);
  try {
    return await db.transaction(async (tx) => {
      const [agent] = await tx.select({
        version: agents.version, status: agents.status, capabilities: agents.capabilities, facilityId: agents.facilityId,
      }).from(agents).where(eq(agents.id, agentId)).limit(1).for("update");
      if (!agent || agent.status === "DISABLED") throw new DiagnosticsError(404, "AGENT_UNAVAILABLE");
      if (!supportsDiagnostics(agent.version, agent.capabilities)) throw new DiagnosticsError(409, "UNSUPPORTED");

      // Only one live request per Agent, including concurrent admins. The unique
      // Agent key protects racing requests even after expiry and across instances.
      await tx.delete(requests).where(and(eq(requests.agentId, agentId), lte(requests.expiresAt, now)));
      await tx.insert(requests).values({ agentId, requestId, requestedBy: userId, lineLimit: lines, expiresAt });
      await tx.insert(auditLogs).values({
        actorType: "USER", actorId: userId, action: "AGENT_DIAGNOSTICS_REQUESTED",
        resource: "agent", resourceId: agentId, facilityId: agent.facilityId,
        metadata: { requestId, lines, expiresAt: expiresAt.toISOString() },
      });
      return { requestId, expiresAt: expiresAt.toISOString() };
    });
  } catch (error) {
    if ([error, (error as { cause?: unknown })?.cause].some((item) =>
      (item as { code?: string })?.code === "ER_DUP_ENTRY")) throw new DiagnosticsError(409, "ALREADY_REQUESTED");
    throw error;
  }
}

export async function receiveDiagnosticsHeartbeat(input: {
  agentId: string; version: string; capabilities: unknown; report?: DiagnosticsReport; now: Date;
}): Promise<DiagnosticsCommand | null> {
  if (!supportsDiagnostics(input.version, input.capabilities)) return null;
  const pending = and(eq(requests.agentId, input.agentId), gt(requests.expiresAt, input.now),
    isNull(requests.responseStatus));
  const [request] = await db.select({
    requestId: requests.requestId, expiresAt: requests.expiresAt, lines: requests.lineLimit,
  }).from(requests).where(pending).limit(1);
  if (!request || !isDiagnosticsLineLimit(request.lines)) return null;

  const report = input.report;
  if (report?.requestId === request.requestId &&
      (report.status === "UNAVAILABLE" || report.entries.length <= request.lines)) {
    await db.update(requests).set({
      responseStatus: report.status,
      encryptedEntries: report.status === "READY" ? seal(input.agentId, request.requestId, report.entries) : null,
    }).where(and(pending, eq(requests.requestId, request.requestId)));
    return null;
  }
  return { requestId: request.requestId, expiresAt: request.expiresAt.toISOString(), lines: request.lines };
}

export async function readDiagnostics(agentId: string, requestId: string, userId: string, now = new Date()): Promise<DiagnosticsView> {
  const scope = and(eq(requests.agentId, agentId), eq(requests.requestId, requestId), eq(requests.requestedBy, userId));
  const [request] = await db.select().from(requests).where(and(scope, gt(requests.expiresAt, now))).limit(1);
  if (!request) {
    await db.delete(requests).where(and(scope, lte(requests.expiresAt, now)));
    return { status: "EXPIRED" };
  }
  const expiresAt = request.expiresAt.toISOString();
  if (request.responseStatus === "READY" && request.encryptedEntries) {
    return { status: "READY", entries: unseal(agentId, requestId, request.encryptedEntries), expiresAt };
  }
  return request.responseStatus === "UNAVAILABLE" ? { status: "UNAVAILABLE" } : { status: "PENDING", expiresAt };
}
