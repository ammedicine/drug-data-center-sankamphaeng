import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "dotenv";
import { drizzle } from "drizzle-orm/mysql2";
import { migrate } from "drizzle-orm/mysql2/migrator";
import mysql from "mysql2/promise";
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { DiagnosticsHeartbeat, readDiagnosticTail } from "../agent/src/diagnostics";
import { GET, POST } from "@/app/api/admin/agent-diagnostics/route";
import { diagnosticsReportSchema } from "@/lib/agent-auth/diagnostics-schema";
import { heartbeatSchema } from "@/lib/agent-auth/heartbeat-schema";
import { ForbiddenError, UnauthorizedError, requireApiUser } from "@/lib/auth/rbac";
import { readDiagnostics, receiveDiagnosticsHeartbeat, requestDiagnostics, supportsDiagnostics } from "@/lib/services/agent-diagnostics";
import type { DiagnosticsCommand, DiagnosticsReport } from "@/lib/shared/agent-diagnostics";

vi.mock("@/lib/auth/rbac", async (original) => ({
  ...await original<typeof import("@/lib/auth/rbac")>(),
  requireApiUser: vi.fn(),
}));

const ts = "2026-12-12T10:00:00.000Z";
const clean = { timestamp: ts, level: "info", event: "SYNC_STARTED" } as const;
const safeMessage = JSON.stringify({ ts, level: "info", message: "sync starting" });
const sensitive = "synthetic-private-HN-48359";
const capability = { remoteDiagnostics: true };
const agentId = "diagnostics-fixture";
const requestId = "ab".repeat(16);
const endpoint = "http://localhost:3013/api/admin/agent-diagnostics";
const operator = {
  userId: "fixture-operator", email: "operator@example.test", fullName: "Fixture operator",
  role: "SUPER_ADMIN", facilityId: null, epoch: 1,
} as const;
const get = () => new NextRequest(`${endpoint}?agentId=${agentId}&requestId=${requestId}`);
const post = (origin = "http://localhost:3013", body: object = { agentId, lines: 100 }) =>
  new NextRequest(endpoint, { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify(body) });

describe("remote diagnostics authorization", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("denies unauthenticated, ADMIN, FACILITY_ADMIN and USER access for reads and writes", async () => {
    vi.mocked(requireApiUser).mockRejectedValueOnce(new UnauthorizedError()).mockRejectedValueOnce(new UnauthorizedError());
    expect((await POST(post())).status).toBe(401);
    expect((await GET(get())).status).toBe(401);
    for (const role of ["ADMIN", "FACILITY_ADMIN", "USER"] as const) {
      vi.mocked(requireApiUser).mockResolvedValue({ ...operator, role });
      expect((await POST(post())).status).toBe(403);
      expect((await GET(get())).status).toBe(403);
    }
    vi.mocked(requireApiUser).mockRejectedValueOnce(new ForbiddenError());
    expect((await GET(get())).status).toBe(403);
  });

  it("is disabled by default and rejects cross-origin, unsupported limits, and caller-supplied paths", async () => {
    vi.mocked(requireApiUser).mockResolvedValue(operator);
    expect((await POST(post())).status).toBe(503);
    vi.stubEnv("AGENT_DIAGNOSTICS_ENABLED", "true");
    vi.stubEnv("AUTH_SECRET", randomUUID());
    expect((await POST(post("http://other.test"))).status).toBe(403);
    expect((await POST(post(undefined, { agentId, lines: 501 }))).status).toBe(400);
    expect((await POST(post(undefined, { agentId, lines: 100, path: "arbitrary.log" }))).status).toBe(400);
    const proxiedLoopback = new NextRequest(endpoint, {
      method: "POST", body: "{}", headers: {
        host: "127.0.0.1:3013", origin: "http://127.0.0.1:3013", "content-type": "application/json",
      },
    });
    expect((await POST(proxiedLoopback)).status).toBe(400);
  });
});

describe("Agent diagnostic log handling", () => {
  const heartbeat = { agentVersion: "1.1.22", hostname: "fixture", installationId: "x", status: "ONLINE", jhcisConnected: false, pcucode: null };
  const folder = () => {
    const root = mkdtempSync(join(tmpdir(), "sdc-diagnostics-"));
    mkdirSync(join(root, "logs"));
    return root;
  };

  it("leaves v1.1.21 and v1.1.22 heartbeat contracts intact and ignores malformed diagnostic reports", () => {
    for (const agentVersion of ["1.1.21", "1.1.22"]) {
      expect(heartbeatSchema.parse({ ...heartbeat, agentVersion }).diagnostics).toBeUndefined();
      expect(supportsDiagnostics(agentVersion, capability)).toBe(false);
    }
    expect(supportsDiagnostics("1.1.23", null)).toBe(false);
    expect(supportsDiagnostics("1.1.23", capability)).toBe(true);
    expect(heartbeatSchema.parse({ ...heartbeat, diagnostics: { status: "READY", requestId, entries: [{ ...clean, raw: sensitive }] } }).diagnostics).toBeUndefined();
    expect(diagnosticsReportSchema.safeParse({ requestId, status: "READY", entries: [{ ...clean, event: sensitive }] }).success).toBe(false);
    expect(diagnosticsReportSchema.safeParse({ requestId, status: "READY", entries: Array(501).fill(clean) }).success).toBe(false);
  });

  it.each([100, 300, 500] as const)("returns the latest %i lines from known daily files only", async (lines) => {
    const root = folder();
    try {
      writeFileSync(join(root, "logs", "agent-2026-12-11.log"), `${safeMessage}\n`.repeat(450));
      writeFileSync(join(root, "logs", "agent-2026-12-12.log"), `${safeMessage}\n`.repeat(87) +
        JSON.stringify({ ts, level: "warn", message: "heartbeat failed" }) + "\npartial entry");
      writeFileSync(join(root, "logs", "worker.log"), `${safeMessage}\n`.repeat(550));
      const entries = await readDiagnosticTail(root, lines);
      expect(entries).toHaveLength(lines);
      expect(entries.slice(0, -1).every((entry) => entry.event === "SYNC_STARTED")).toBe(true);
      expect(entries.at(-1)?.event).toBe("HEARTBEAT_FAILED");
      expect(Buffer.byteLength(JSON.stringify(entries))).toBeLessThan(256 * 1024);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("omits all metadata, free text, and malformed lines and refuses a redirected logs directory", async () => {
    const root = folder();
    const other = folder();
    try {
      writeFileSync(join(root, "logs", "agent-2026-12-12.log"), [
        JSON.stringify({ ts, level: "info", message: "sync starting", meta: {
          password: sensitive, connectionString: `mysql://name:${sensitive}@host/db`,
          note: `Authorization: Bearer ${sensitive}`, patientId: sensitive,
        } }),
        JSON.stringify({ ts: sensitive, level: sensitive, message: `sync starting ${sensitive}` }),
        `broken ${sensitive}`, "",
      ].join("\n"));
      const entries = await readDiagnosticTail(root, 100);
      expect(entries).toEqual([clean, ...Array(2).fill({ timestamp: "", level: "info", event: "REDACTED" })]);
      expect(JSON.stringify(entries)).not.toContain(sensitive);
      rmSync(join(root, "logs"), { recursive: true });
      symlinkSync(join(other, "logs"), join(root, "logs"), "junction");
      await expect(readDiagnosticTail(root, 100)).rejects.toThrow("Invalid log directory");
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(other, { recursive: true, force: true });
    }
  });

  it("reuses a sanitized capture during duplicate delivery and clears it after acknowledgement", async () => {
    const root = folder();
    try {
      const command: DiagnosticsCommand = { requestId, lines: 100, expiresAt: "2026-12-12T10:03:00.000Z" };
      writeFileSync(join(root, "logs", "agent-2026-12-12.log"), `${safeMessage}\n`);
      const agent = new DiagnosticsHeartbeat();
      agent.receive(command, ts, root, agentId);
      await vi.waitFor(() => expect(agent.pending(agentId)).toEqual({ requestId, status: "READY", entries: [clean] }));
      agent.receive(command, ts, "does-not-exist", agentId);
      expect(agent.pending(agentId)?.status).toBe("READY");
      agent.receive(null, ts, root, agentId, requestId);
      expect(agent.pending(agentId)).toBeUndefined();
      agent.receive(command, command.expiresAt, root, agentId);
      expect(agent.pending(agentId)).toBeUndefined();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe.skipIf(process.env.SDC_DIAGNOSTICS_MYSQL_FIXTURE !== "1")("durable diagnostics on disposable MySQL", () => {
  const schema = `sdc_diag_test_${randomUUID().replaceAll("-", "")}`;
  let control: mysql.Connection | undefined;
  let sql: mysql.Connection | undefined;
  let created = false;
  const report = (id: string): DiagnosticsReport => ({ status: "READY", requestId: id, entries: [clean] });
  const beat = (agent: string, now: Date, diagnostics?: DiagnosticsReport, version = "1.1.23") =>
    receiveDiagnosticsHeartbeat({ agentId: agent, version, capabilities: capability, now, report: diagnostics });

  beforeAll(async () => {
    const url = new URL(parse(readFileSync(".env.local")).DATABASE_URL);
    if (url.protocol !== "mysql:" || url.hostname !== "127.0.0.1" ||
        (url.port || "3306") !== "3306" || url.pathname !== "/sdc_fleet_central") {
      throw new Error("Fixture requires confirmed loopback Central credentials");
    }
    url.search = "";
    url.pathname = "/";
    control = await mysql.createConnection(url.toString());
    await control.query(`CREATE DATABASE \`${schema}\``);
    created = true;
    url.pathname = `/${schema}`;
    vi.stubEnv("DATABASE_URL", url.toString());
    vi.stubEnv("AUTH_SECRET", randomUUID());
    sql = await mysql.createConnection(url.toString());
    await migrate(drizzle(sql), { migrationsFolder: "./drizzle" });
    await sql.query("INSERT INTO facilities (id, code, jhcis_pcucode, name) VALUES ('fixture','FIX','99999','Synthetic')");
    await sql.query("INSERT INTO agents (id, name, facility_id, version, capabilities) VALUES (?, 'Synthetic', 'fixture', '1.1.23', ?), ('old-fixture','Old','fixture','1.1.22', ?)",
      [agentId, JSON.stringify(capability), JSON.stringify(capability)]);
  }, 45_000);

  afterAll(async () => {
    await global.__centralPool?.end();
    global.__centralPool = undefined;
    global.__centralDb = undefined;
    await sql?.end();
    if (created) await control!.query(`DROP DATABASE \`${schema}\``);
    await control?.end();
    vi.unstubAllEnvs();
  });

  it("durably delivers one exact request, audits metadata, rejects cross-Agent and cross-operator access, and expires", async () => {
    const now = new Date(ts);
    const requester = operator.userId;
    await expect(requestDiagnostics("old-fixture", requester, 100, now)).rejects.toMatchObject({ code: "UNSUPPORTED" });
    const requested = await requestDiagnostics(agentId, requester, 100, now);
    const id = requested.requestId;
    await expect(requestDiagnostics(agentId, "different", 300, now)).rejects.toMatchObject({ code: "ALREADY_REQUESTED" });
    expect(await readDiagnostics(agentId, id, requester, now)).toMatchObject({ status: "PENDING" });
    expect(await beat(agentId, now, undefined, "1.1.22")).toBeNull();
    expect(await beat("other-fixture", now, report(id))).toBeNull();
    expect(await beat(agentId, now, report(requestId))).toEqual({ ...requested, lines: 100 });
    expect(await beat(agentId, now)).toEqual({ ...requested, lines: 100 });
    expect(await beat(agentId, now, report(id))).toBeNull();
    expect(await beat(agentId, now, { requestId: id, status: "UNAVAILABLE" })).toBeNull();
    expect(await readDiagnostics(agentId, id, "different", now)).toEqual({ status: "EXPIRED" });
    expect(await readDiagnostics(agentId, id, requester, now)).toEqual({ status: "READY", entries: [clean], expiresAt: requested.expiresAt });
    const [rows] = await sql!.query<mysql.RowDataPacket[]>("SELECT encrypted_entries FROM agent_diagnostics_requests");
    expect(rows[0].encrypted_entries).not.toContain(clean.event);
    const [audit] = await sql!.query<mysql.RowDataPacket[]>("SELECT metadata FROM audit_logs WHERE action = 'AGENT_DIAGNOSTICS_REQUESTED'");
    expect(audit[0].metadata).toEqual({ requestId: id, lines: 100, expiresAt: requested.expiresAt });
    const expired = new Date(requested.expiresAt);
    expect(await beat(agentId, expired, report(id))).toBeNull();
    expect(await readDiagnostics(agentId, id, requester, expired)).toEqual({ status: "EXPIRED" });
    const replacement = await requestDiagnostics(agentId, requester, 500, expired);
    expect(await beat(agentId, expired, report(id))).toEqual({ ...replacement, lines: 500 });
  });
});
