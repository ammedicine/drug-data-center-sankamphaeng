export const DIAGNOSTICS_LINE_LIMITS = [100, 300, 500] as const;
export type DiagnosticsLineLimit = (typeof DIAGNOSTICS_LINE_LIMITS)[number];
export const DIAGNOSTICS_MAX_BYTES = 256 * 1024;
export const DIAGNOSTICS_TTL_MS = 3 * 60 * 1000;
export const DIAGNOSTICS_LEVELS = ["debug", "info", "warn", "error"] as const;

// Exact matches only. Neither the original message nor its metadata crosses the wire.
export const DIAGNOSTICS_MESSAGES = {
  AGENT_STARTED: "agent started",
  AGENT_STOPPING: "agent stopping",
  HEARTBEAT_FAILED: "heartbeat failed",
  HEARTBEAT_ACK: "heartbeat acknowledged",
  SYNC_TRIGGERED: "sync triggered",
  SYNC_STARTED: "sync starting",
  SYNC_FINISHED: "sync finished",
  SYNC_FAILED: "scheduled sync failed",
  CHUNK_UPLOAD_FAILED: "chunk upload failed",
  CHUNKS_RECOVERED: "recovered orphaned chunks",
  JHCIS_UNREACHABLE: "JHCIS not reachable during heartbeat",
  VERIFY_FINISHED: "verify finished",
  VERIFY_FAILED: "verify failed",
  DRUG_MASTER_UPLOADED: "drug master uploaded",
  DRUG_MASTER_FAILED: "drug master upload failed - continuing with usage records",
  UPDATE_RECEIVED: "ได้รับคำสั่งอัปเดตจากศูนย์กลาง",
  PAUSED: "ผู้ดูแลระบบส่วนกลางสั่งหยุดการซิงก์",
  RESUMED: "ผู้ดูแลระบบส่วนกลางเปิดการซิงก์อีกครั้ง",
  REDACTED: "[ปิดบังรายละเอียด]",
} as const;

export interface DiagnosticsCommand {
  requestId: string;
  lines: DiagnosticsLineLimit;
  expiresAt: string;
}

export interface DiagnosticsLine {
  timestamp: string;
  level: (typeof DIAGNOSTICS_LEVELS)[number];
  event: keyof typeof DIAGNOSTICS_MESSAGES;
}

export type DiagnosticsReport = {
  requestId: string;
} & ({ status: "READY"; entries: DiagnosticsLine[] } | { status: "UNAVAILABLE" });

export type DiagnosticsView =
  | { status: "PENDING"; expiresAt: string }
  | { status: "READY"; entries: DiagnosticsLine[]; expiresAt: string }
  | { status: "UNAVAILABLE" | "EXPIRED" };

export function isDiagnosticsLineLimit(value: unknown): value is DiagnosticsLineLimit {
  return DIAGNOSTICS_LINE_LIMITS.some((limit) => limit === value);
}
