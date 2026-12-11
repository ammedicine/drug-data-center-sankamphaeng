import { describe, expect, it } from "vitest";
import { heartbeatSchema } from "@/lib/agent-auth/heartbeat-schema";
import { parseCapabilities } from "@/lib/shared/agent-build";
import { verifyHeartbeatConfig } from "@/lib/services/verify-requests";

const body = {
  agentVersion: "1.1.21", hostname: "fixture", installationId: "fixture",
  status: "ONLINE", jhcisConnected: false, pcucode: "00000",
};
const now = new Date("2026-12-11T10:00:00.000Z");
const pending = new Date("2026-12-11T10:00:01.000Z");

describe("backward-compatible Verify heartbeat", () => {
  it.each(["1.1.16", "1.1.20", "1.1.21"])("keeps the old capability and response contract for %s", (agentVersion) => {
    const parsed = heartbeatSchema.parse({ ...body, agentVersion, syncRanAt: now.toISOString() });
    expect(parseCapabilities(parsed.capabilities).verifyRequestAck).toBe(false);
    expect(verifyHeartbeatConfig({ supported: false, legacyRequested: true, now, pending }))
      .toEqual({ verifyRequested: true });
  });

  it("accepts only canonical second-precision acknowledgement ids", () => {
    const valid = { ...body, agentVersion: "1.1.22", capabilities: { verifyRequestAck: true },
      verifyAcknowledgedRequestId: now.toISOString() };
    expect(heartbeatSchema.parse(valid).verifyAcknowledgedRequestId).toBe(now.toISOString());
    expect(parseCapabilities(heartbeatSchema.parse(valid).capabilities).verifyRequestAck).toBe(true);
    expect(heartbeatSchema.safeParse({ ...valid, verifyAcknowledgedRequestId: "2026-12-11T10:00:00.123Z" }).success).toBe(false);
  });

  it("does not offer a future request early or confirm one still pending after clock skew", () => {
    expect(verifyHeartbeatConfig({ supported: true, legacyRequested: false, now, pending }))
      .toEqual({ verifyRequested: false, verifyRequestId: null });
    expect(verifyHeartbeatConfig({ supported: true, legacyRequested: false, now, pending, acknowledged: pending.toISOString() }))
      .toEqual({ verifyRequested: false, verifyRequestId: pending.toISOString() });
    expect(verifyHeartbeatConfig({ supported: true, legacyRequested: false, now: pending, pending }))
      .toEqual({ verifyRequested: true, verifyRequestId: pending.toISOString() });
  });
});
