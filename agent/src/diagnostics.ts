import { lstat, open, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";

import {
  DIAGNOSTICS_LEVELS, DIAGNOSTICS_MAX_BYTES, DIAGNOSTICS_MESSAGES, DIAGNOSTICS_TTL_MS,
  isDiagnosticsLineLimit, type DiagnosticsCommand, type DiagnosticsLine,
  type DiagnosticsLineLimit, type DiagnosticsReport,
} from "@shared/agent-diagnostics";

const MAX_TAIL_BYTES = 2 * 1024 * 1024;
const events = new Map<string, DiagnosticsLine["event"]>(
  Object.entries(DIAGNOSTICS_MESSAGES).map(([event, message]) => [message, event as DiagnosticsLine["event"]]),
);

function safeLine(raw: string): DiagnosticsLine {
  const fallback: DiagnosticsLine = { timestamp: "", level: "info", event: "REDACTED" };
  try {
    const entry = JSON.parse(raw);
    if (!entry || typeof entry !== "object") return fallback;
    const timestamp = entry.ts;
    const level = entry.level;
    return {
      timestamp: typeof timestamp === "string" &&
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(timestamp) &&
        Number.isFinite(Date.parse(timestamp)) ? timestamp : "",
      level: DIAGNOSTICS_LEVELS.find((allowed) => allowed === level) ?? "info",
      event: typeof entry.message === "string" ? events.get(entry.message) ?? "REDACTED" : "REDACTED",
    };
  } catch {
    return fallback;
  }
}

/** Reads only complete lines from the daily files created by logger.ts. */
export async function readDiagnosticTail(dataDirectory: string, limit: DiagnosticsLineLimit) {
  const root = await realpath(dataDirectory);
  const directory = join(root, "logs");
  const originalDirectory = await lstat(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!originalDirectory) return [];
  if (!originalDirectory.isDirectory() || await realpath(directory) !== directory) throw new Error("Invalid log directory");
  const names = (await readdir(directory, { withFileTypes: true }))
    .filter((file) => file.isFile() && /^agent-\d{4}-\d{2}-\d{2}\.log$/.test(file.name))
    .map((file) => file.name).sort().reverse();
  let remainingBytes = MAX_TAIL_BYTES;
  const newest: DiagnosticsLine[] = [];
  for (const name of names) {
    if (newest.length === limit || remainingBytes === 0) break;
    const path = join(directory, name);
    const before = await lstat(path);
    if (!before.isFile() || before.nlink !== 1 || await realpath(path) !== path) continue;
    const file = await open(path, "r");
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.nlink !== 1 || stat.dev !== before.dev || stat.ino !== before.ino ||
          await realpath(path) !== path) continue;
      const length = Math.min(stat.size, remainingBytes);
      if (!length) continue;
      const offset = stat.size - length;
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await file.read(buffer, 0, length, offset);
      remainingBytes -= length;
      const lines = buffer.toString("utf8", 0, bytesRead).split("\n");
      lines.pop(); // Never return a partial line while the logger is appending.
      if (offset > 0) lines.shift(); // First entry may begin outside the bounded tail.
      for (let i = lines.length - 1; i >= 0 && newest.length < limit; i--) {
        if (lines[i].trim()) newest.push(safeLine(lines[i]));
      }
    } finally {
      await file.close();
    }
  }
  return newest.reverse();
}

/** The Agent can regenerate a snapshot after restart until Central accepts it. */
export class DiagnosticsHeartbeat {
  private capture?: { id: string; agentId: string; deadline: number; report?: DiagnosticsReport };

  pending(agentId: string) {
    if (this.capture && (this.capture.deadline <= Date.now() || this.capture.agentId !== agentId)) this.capture = undefined;
    return this.capture?.report;
  }

  receive(command: DiagnosticsCommand | null | undefined, serverTime: string, directory: string, agentId: string, sentId?: string) {
    if (command === undefined) return; // Older Central or a transient diagnostics lookup failure.
    if (command === null) {
      if (this.capture?.id === sentId) this.capture = undefined;
      return;
    }
    const remaining = Date.parse(command.expiresAt) - Date.parse(serverTime);
    if (!/^[0-9a-f]{32}$/.test(command.requestId) || !isDiagnosticsLineLimit(command.lines) ||
        !(remaining > 0 && remaining <= DIAGNOSTICS_TTL_MS) || this.capture?.id === command.requestId) return;
    const capture: NonNullable<DiagnosticsHeartbeat["capture"]> = {
      id: command.requestId, agentId, deadline: Date.now() + remaining,
    };
    this.capture = capture;
    void readDiagnosticTail(directory, command.lines).then((entries) => {
      const report: DiagnosticsReport = { requestId: capture.id, status: "READY", entries };
      capture.report = Buffer.byteLength(JSON.stringify(report)) <= DIAGNOSTICS_MAX_BYTES
        ? report : { requestId: capture.id, status: "UNAVAILABLE" };
    }).catch(() => {
      capture.report = { requestId: capture.id, status: "UNAVAILABLE" };
    });
  }
}
