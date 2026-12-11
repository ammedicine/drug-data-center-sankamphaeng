/**
 * A month is complete when every source row is accounted for.
 *
 * February 2024 at the reference สถานบริการ holds two dispensing rows and one
 * of them has an empty drugcode, so the centre stores one and refuses the
 * other - permanently, by design, with the reason recorded. Reconciliation
 * compared JHCIS's count against the centre's accepted count, saw 2 against 1,
 * and concluded the month was short. It then repaired it, checked again, saw 2
 * against 1, and did the same thing on the next schedule, and the next: an
 * hourly loop that also pinned the agent's watermark to February 2024 so it
 * never reached the present.
 *
 * These tests use a real MySQL database shaped like JHCIS, because the fix
 * lives half in SQL, and a fake reader would prove nothing about it. They skip
 * when no local MySQL is available.
 */
import { createServer, type Server } from "node:http";
import { existsSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import mysql from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { OfflineQueue } from "../agent/src/queue/queue";
import { NormalSyncRecoveryStore } from "../agent/src/recovery";

import {
  ELIGIBLE_SOURCE_ROW_SQL,
  INELIGIBLE_SOURCE_ROW_SQL,
  isIneligibleSourceRow,
} from "@/lib/shared/ingest-rules";

const SERVER = { host: "127.0.0.1", port: 3306, user: "root", password: "" };
const DB = "sdc_test_reconcile";
const PCUCODE = "T9001";

let available = false;
let workDir: string;
let server: Server;
let baseUrl = "";
let acknowledgeSupersession = false;
let remoteVerifyRequestId: string | null | undefined;

/** What the mock centre was asked to do, in order. */
const calls = {
  starts: [] as Array<{ batchRef: string; from: string; to: string; recordsRead: number }>,
  completes: [] as Array<{ batchRef: string; status: string; lastVisitDate: string | null }>,
  uploads: 0,
  auditMonths: [] as Array<{ month: string; rows: number }>,
  auditRequests: 0,
  uploadedDates: [] as string[],
  verifyAcknowledgements: [] as Array<string | undefined>,
};

async function buildSource() {
  const root = await mysql.createConnection(SERVER);
  await root.query(`CREATE DATABASE IF NOT EXISTS \`${DB}\` CHARACTER SET utf8mb4`);
  await root.end();

  const c = await mysql.createConnection({ ...SERVER, database: DB });
  for (const ddl of [
    `CREATE TABLE IF NOT EXISTS office (offid VARCHAR(9) PRIMARY KEY, offname VARCHAR(200))`,
    `CREATE TABLE IF NOT EXISTS chospital (hoscode VARCHAR(9) PRIMARY KEY, hosname VARCHAR(200))`,
    `CREATE TABLE IF NOT EXISTS cdrugunitsell (unitsellcode VARCHAR(15) PRIMARY KEY, unitsellname VARCHAR(100))`,
    `CREATE TABLE IF NOT EXISTS cdrug (drugcode CHAR(24) PRIMARY KEY, drugname VARCHAR(255),
       drugnamethai VARCHAR(255), druggenericname VARCHAR(220), drugtype CHAR(2), drugtypesub CHAR(2),
       drugflag CHAR(1), unitsell VARCHAR(15), unitusage VARCHAR(15))`,
    `CREATE TABLE IF NOT EXISTS visit (pcucode CHAR(5), visitno INT, visitdate DATE, dateupdate DATETIME,
       PRIMARY KEY (pcucode, visitno), KEY vs_date (visitdate, visitno))`,
    `CREATE TABLE IF NOT EXISTS visitdrug (pcucode CHAR(5), visitno INT, drugcode CHAR(24), unit INT,
       dose VARCHAR(100), clinic CHAR(5), dateupdate DATETIME, PRIMARY KEY (pcucode, visitno, drugcode))`,
  ]) await c.query(ddl);
  for (const t of ["visitdrug", "visit", "cdrug", "cdrugunitsell", "chospital", "office"]) {
    await c.query(`DELETE FROM \`${t}\``);
  }

  await c.query(`INSERT INTO office VALUES ('0000x','placeholder'), (?, 'ทดสอบ')`, [PCUCODE]);
  await c.query(`INSERT INTO chospital VALUES (?, 'สถานพยาบาลทดสอบ')`, [PCUCODE]);
  await c.query(`INSERT INTO cdrugunitsell VALUES ('027','เม็ด')`);
  await c.query(
    `INSERT INTO cdrug (drugcode, drugname, drugtype, drugflag, unitsell, unitusage)
     VALUES ('D001','TEST DRUG','01','1','027','027')`,
  );

  // February 2024, exactly as production has it: two dispensing rows, one of
  // which the centre can never store.
  await c.query(`INSERT INTO visit VALUES (?, 1, '2024-02-15', '2024-02-15 08:00:00')`, [PCUCODE]);
  await c.query(`INSERT INTO visit VALUES (?, 2, '2024-02-20', '2024-02-20 08:00:00')`, [PCUCODE]);
  await c.query(
    `INSERT INTO visitdrug VALUES (?, 1, 'D001', 10, '1x3', '001', '2024-02-15 08:30:00')`, [PCUCODE]);
  await c.query(
    `INSERT INTO visitdrug VALUES (?, 2, '', 5, '1x1', '001', '2024-02-20 08:30:00')`, [PCUCODE]);
  // A later month that is genuinely complete, so the run has something to skip.
  // Dispensing from long before any sensible collection floor. Production
  // JHCIS at these สถานบริการ holds rows back to 2006; these stand in for it,
  // and exist so a test can prove they are never read rather than assuming it.
  await c.query(`INSERT INTO visit VALUES (?, 90, '2019-05-05', '2019-05-05 08:00:00')`, [PCUCODE]);
  await c.query(
    `INSERT INTO visitdrug VALUES (?, 90, 'D001', 3, '1x1', '001', '2019-05-05 08:30:00')`, [PCUCODE]);
  await c.query(`INSERT INTO visit VALUES (?, 91, '2021-08-08', '2021-08-08 08:00:00')`, [PCUCODE]);
  await c.query(
    `INSERT INTO visitdrug VALUES (?, 91, 'D001', 4, '1x1', '001', '2021-08-08 08:30:00')`, [PCUCODE]);

  await c.query(`INSERT INTO visit VALUES (?, 3, '2024-03-10', '2024-03-10 08:00:00')`, [PCUCODE]);
  await c.query(
    `INSERT INTO visitdrug VALUES (?, 3, 'D001', 7, '1x1', '001', '2024-03-10 08:30:00')`, [PCUCODE]);
  await c.end();
}

beforeAll(async () => {
  try {
    await buildSource();
    available = true;
  } catch {
    available = false;
    return;
  }

  workDir = mkdtempSync(resolve(tmpdir(), "sdc-reconcile-"));
  process.env.AGENT_DATA_DIR = workDir;

  const { AGENT_HEADERS, buildSigningString, signRequest } = await import("@/lib/shared/canonical");
  const secret = "reconcile-secret-reconcile-secret-reconcile";

  server = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on("data", (c: Buffer) => parts.push(c));
    req.on("end", () => {
      const body = Buffer.concat(parts).toString("utf8");
      const path = req.url ?? "";
      const headers = req.headers as Record<string, string>;
      // Signed with the production signing code, so nothing is being proved
      // through a door the real server does not have.
      const expected = signRequest(
        secret,
        buildSigningString({
          method: req.method ?? "POST",
          path,
          timestamp: headers[AGENT_HEADERS.timestamp],
          nonce: headers[AGENT_HEADERS.nonce],
          body,
        }),
      );
      if (expected !== headers[AGENT_HEADERS.signature]) {
        res.writeHead(401).end(JSON.stringify({ error: { code: "BAD_SIGNATURE" } }));
        return;
      }

      const parsed = body ? JSON.parse(body) : {};
      let payload: Record<string, unknown> = { ok: true };

      if (path.endsWith("/heartbeat")) {
        calls.verifyAcknowledgements.push(parsed.verifyAcknowledgedRequestId);
        payload = {
          ok: true,
          config: {
            facilityId: "FAC-1", facilityCode: "TEST-REC", facilityName: "ทดสอบ",
            expectedPcucode: PCUCODE, syncIntervalMinutes: 60, reprocessDays: 7,
            lastSyncedVisitDate: null, uploadChunkSize: 500,
            disabled: false, syncRequested: false, verifyRequested: false,
            ...(remoteVerifyRequestId !== undefined ? { verifyRequestId: remoteVerifyRequestId,
              verifyRequested: remoteVerifyRequestId !== null } : {}),
          },
        };
      } else if (path.endsWith("/sync/start")) {
        calls.starts.push({
          batchRef: String(parsed.batchRef), from: String(parsed.rangeFrom),
          to: String(parsed.rangeTo), recordsRead: Number(parsed.recordsRead),
        });
        if (acknowledgeSupersession && parsed.supersedesBatchRef) {
          payload.supersededBatchRef = parsed.supersedesBatchRef;
        }
      } else if (path.endsWith("/sync/complete")) {
        calls.completes.push({
          batchRef: String(parsed.batchRef), status: String(parsed.status),
          lastVisitDate: parsed.lastVisitDate ?? null,
        });
      } else if (path.endsWith("/sync/upload")) {
        const records = (parsed.records ?? []) as Array<{ usageDate?: string }>;
        if (records.length) calls.uploads += 1;
        // Recorded so a test can assert what actually reached the centre,
        // rather than inferring it from a count.
        for (const r of records) if (r.usageDate) calls.uploadedDates.push(r.usageDate);
        payload = { accepted: records.length, rejected: 0, rejects: [] };
      } else if (path.endsWith("/sync/audit")) {
        calls.auditRequests += 1;
        payload = { months: calls.auditMonths, total: calls.auditMonths.reduce((a, m) => a + m.rows, 0) };
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  baseUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;

  writeFileSync(
    resolve(workDir, "agent.config.json"),
    JSON.stringify({
      agentId: "rec-agent", keyId: "rec-key", secret, centralApiUrl: baseUrl,
      facilityId: "FAC-1", facilityCode: "TEST-REC", facilityName: "ทดสอบ",
      expectedPcucode: PCUCODE, installationId: "rec", syncIntervalMinutes: 60,
      reprocessDays: 7, enrolledAt: new Date().toISOString(),
    }),
    "utf8",
  );
  writeFileSync(
    resolve(workDir, "jhcis.json"),
    JSON.stringify({ ...SERVER, database: DB }),
    "utf8",
  );
}, 120_000);

afterAll(async () => {
  server?.close();
  if (workDir) rmSync(workDir, { recursive: true, force: true });
  delete process.env.AGENT_DATA_DIR;
});

const state = () => JSON.parse(readFileSync(resolve(workDir, "state.json"), "utf8"));
function reset(watermark: string | null) {
  calls.starts.length = 0;
  calls.completes.length = 0;
  calls.uploads = 0;
  calls.uploadedDates.length = 0;
  calls.auditRequests = 0;
  writeFileSync(
    resolve(workDir, "state.json"),
    JSON.stringify({ lastSyncedVisitDate: watermark, lastSyncAt: null, batchSequence: 0 }),
    "utf8",
  );
}

let counter = 0;
async function runner() {
  process.env.AGENT_DATA_DIR = workDir;
  const mod = await import(`../agent/src/sync?rec=${counter++}`);
  return new mod.SyncRunner();
}

describe("the rule for what the centre can store", () => {
  it("CASE 1/5: names the permanently unstorable rows, and only those", () => {
    expect(isIneligibleSourceRow({ drugCode: "", visitNo: 1 })).toBe(true);
    expect(isIneligibleSourceRow({ drugCode: "   ", visitNo: 1 })).toBe(true);
    expect(isIneligibleSourceRow({ drugCode: null, visitNo: 1 })).toBe(true);
    expect(isIneligibleSourceRow({ drugCode: "D001", visitNo: 0 })).toBe(true);
    expect(isIneligibleSourceRow({ drugCode: "D001", visitNo: -1 })).toBe(true);
    // A perfectly ordinary row, and one that is merely unusual.
    expect(isIneligibleSourceRow({ drugCode: "D001", visitNo: 1 })).toBe(false);
    expect(isIneligibleSourceRow({ drugCode: " D001 ", visitNo: 999_999 })).toBe(false);
  });

  it("the SQL and the predicate agree, row for row", async () => {
    if (!available) return;
    // The two halves of the rule live side by side precisely so they cannot
    // drift; this asserts it against a real server rather than by reading.
    const c = await mysql.createConnection({ ...SERVER, database: DB });
    const [rows] = (await c.query(
      `SELECT vd.visitno, vd.drugcode, ${INELIGIBLE_SOURCE_ROW_SQL} AS sql_says
         FROM visitdrug vd WHERE vd.pcucode = ?`,
      [PCUCODE],
    )) as [Array<Record<string, unknown>>, unknown];
    await c.end();

    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      const ts = isIneligibleSourceRow({
        drugCode: row.drugcode as string,
        visitNo: Number(row.visitno),
      });
      expect(Boolean(Number(row.sql_says)), `row visitno=${row.visitno}`).toBe(ts);
    }
  });

  it("counts only storable rows per month", async () => {
    if (!available) return;
    const { JhcisConnection } = await import("../agent/src/jhcis/connection");
    const { SchemaInspector } = await import("../agent/src/jhcis/schema-inspector");
    const { UsageExtractor } = await import("../agent/src/jhcis/extractor");
    const db = new JhcisConnection();
    const inspector = new SchemaInspector(db);
    const { report, mapping } = await inspector.inspect();
    expect(report.dataQuality?.visitDrugRows).toBeGreaterThan(0);
    const query = vi.spyOn(db, "query");
    try {
      const lean = await inspector.inspect({ includeDataQuality: false });
      expect(lean.mapping).toEqual(mapping);
      expect(lean.report.pcucode).toBe(report.pcucode);
      expect(lean.report.dataQuality).toBeUndefined();
      const statements = query.mock.calls.map(([statement]) => statement);
      expect(statements.filter((statement) => statement.includes("information_schema.COLUMNS"))).toHaveLength(1);
      expect(statements.some((statement) => statement.includes("SUM(CASE WHEN v.visitno IS NULL"))).toBe(false);
    } finally {
      query.mockRestore();
    }
    const tally = await new UsageExtractor(db, mapping!).monthlyTally(PCUCODE, "2024-01-01", "2024-12-31");
    await db.close();

    const feb = tally.find((t) => t.month === "2024-02");
    // Two rows in JHCIS, one of them unstorable: the month counts as one.
    expect(feb?.rows).toBe(1);
    expect(tally.find((t) => t.month === "2024-03")?.rows).toBe(1);
  }, 60_000);
});

describe("a month whose only difference is a row the centre must refuse", () => {
  it("does not skip extraction based on matching monthly counts", async () => {
    if (!available) return;
    // Exactly production: the centre holds the one storable February row.
    calls.auditMonths = [{ month: "2024-02", rows: 1 }, { month: "2024-03", rows: 1 }];
    reset("2024-02-29");

    const result = await (await runner()).run({ mode: "INCREMENTAL", from: null, to: "2024-03-31" });

    expect(calls.uploads).toBe(1);
    expect(result.recordsRead).toBe(0);
    expect(result.recordsSent).toBe(1);
    expect(calls.auditRequests).toBe(0);
  }, 120_000);

  it("CASE 6/7: a fully verified range advances progress to the range end", async () => {
    if (!available) return;
    calls.auditMonths = [{ month: "2024-02", rows: 1 }, { month: "2024-03", rows: 1 }];
    reset("2024-02-29");

    await (await runner()).run({ mode: "INCREMENTAL", from: null, to: "2024-03-31" });

    // The watermark used to stay where it was, because a run that needed to
    // move no rows opened no batch and reported no progress.
    expect(state().lastSyncedVisitDate).toBe("2024-03-31");
    expect(calls.completes.at(-1)).toMatchObject({
      status: "COMPLETED",
      lastVisitDate: "2024-03-31",
    });
    // It went through the ordinary authenticated pair, not a side door.
    expect(calls.starts.at(-1)).toMatchObject({ recordsRead: 0 });
  }, 120_000);

  it("CASE 4/8: a genuinely missing row still reads, and does not claim the range", async () => {
    if (!available) return;
    // The centre is short a storable row in March - a real gap.
    calls.auditMonths = [{ month: "2024-02", rows: 1 }, { month: "2024-03", rows: 0 }];
    reset("2024-02-29");

    const result = await (await runner()).run({ mode: "INCREMENTAL", from: null, to: "2024-03-31" });

    // The requested rolling window was read.
    expect(result.recordsSent).toBeGreaterThan(0);
    expect(calls.uploads).toBeGreaterThan(0);
    expect(calls.starts.at(-1)?.from).toBe("2024-02-22");
  }, 120_000);

  it("does not scan historical bounds, estimate rows or audit a routine window", async () => {
    expect(available).toBe(true);
    const instance = await runner();
    const { UsageExtractor } = await import("../agent/src/jhcis/extractor");
    const minimum = vi.spyOn(UsageExtractor.prototype, "minUsageDate").mockRejectedValue(new Error("unexpected MIN"));
    const maximum = vi.spyOn(UsageExtractor.prototype, "maxUsageDate").mockRejectedValue(new Error("unexpected MAX"));
    const count = vi.spyOn(UsageExtractor.prototype, "countUsage").mockRejectedValue(new Error("unexpected estimate"));
    const today = new Date().toISOString().slice(0, 10);
    reset(today);
    try {
      const result = await instance.run({ mode: "INCREMENTAL" });
      expect(result).toMatchObject({ rangeTo: today, recordsRead: 0, recordsSent: 0 });
      expect(calls.auditRequests).toBe(0);
      expect(calls.completes.at(-1)).toMatchObject({ status: "COMPLETED", lastVisitDate: today });
    } finally {
      minimum.mockRestore();
      maximum.mockRestore();
      count.mockRestore();
    }
  });

  it("reports a Central-only month without repairing it or acknowledging Verify", async () => {
    expect(available).toBe(true);
    const instance = await runner();
    const { UsageExtractor } = await import("../agent/src/jhcis/extractor");
    const tally = vi.spyOn(UsageExtractor.prototype, "monthlyTally").mockResolvedValue([]);
    reset("2024-03-31");
    calls.auditMonths = [{ month: "2024-03", rows: 2 }];
    try {
      const result = await instance.verify({ from: "2024-03-01", to: "2024-03-31" });
      const surplus = [{ month: "2024-03", jhcis: 0, central: 2 }];
      expect(result).toMatchObject({ checked: 1, mismatched: surplus, unresolved: surplus, repaired: 0 });
      expect(await instance.verifyRequested("2026-12-11T00:00:00.000Z")).toBe(false);
      expect(calls.starts).toHaveLength(0);
      expect(calls.uploads).toBe(0);
      expect(calls.auditRequests).toBe(2);
    } finally {
      tally.mockRestore();
    }
  });

  it("CASE 9/10: an empty central watermark verifies the configured collection range", async () => {
    if (!available) return;
    // A newly enrolled agent for a สถานบริการ whose data is already complete -
    // the case that sent production back to 2024 and kept it there.
    calls.auditMonths = [{ month: "2024-02", rows: 1 }, { month: "2024-03", rows: 1 }];
    reset(null);

    const result = await (await runner()).run({
      mode: "INCREMENTAL", from: "2024-01-01", to: "2024-03-31",
    });

    expect(calls.uploads).toBe(1);
    expect(result.recordsSent).toBe(3);
    expect(state().lastSyncedVisitDate).toBe("2024-03-31");
  }, 120_000);

  it("rechecks the bounded rolling window without moving progress backward", async () => {
    if (!available) return;
    calls.auditMonths = [{ month: "2024-02", rows: 1 }, { month: "2024-03", rows: 1 }];
    reset("2024-02-29");

    const first = await runner();
    await first.run({ mode: "INCREMENTAL", from: null, to: "2024-03-31" });
    const afterFirst = calls.starts.length;
    expect(state().lastSyncedVisitDate).toBe("2024-03-31");

    await (await runner()).run({ mode: "INCREMENTAL", from: null, to: "2024-03-31" });
    expect(calls.starts.length).toBe(afterFirst + 1);
    expect(calls.starts.at(-1)?.from).toBe("2024-03-24");
    expect(state().lastSyncedVisitDate).toBe("2024-03-31");

    // A day with something new still gets its one batch.
    await (await runner()).run({ mode: "INCREMENTAL", from: null, to: "2024-04-30" });
    expect(calls.starts.length).toBe(afterFirst + 2);
    expect(state().lastSyncedVisitDate).toBe("2024-04-30");
  }, 180_000);
});

describe("after the centre's data for a สถานบริการ is deliberately cleared", () => {
  it("recollects from the configured floor, not from 2006, and does not stall", async () => {
    if (!available) return;
    // The exact production sequence from this morning. An administrator purged
    // 05957 through the supported action; that resets the centre's watermark to
    // NULL by design. The agent adopted the NULL, lost its own position, and
    // walked back to 2006 - collecting 268,474 rows of which 252,698 predated
    // anything the สถานบริการ meant to keep.
    //
    // The floor is what makes the same sequence safe. It must recollect, and
    // it must start where it was told to.
    writeFileSync(
      resolve(workDir, "settings.json"),
      JSON.stringify({ autoSyncEnabled: true, syncStartDate: "2022-10-01" }),
      "utf8",
    );
    // The centre holds nothing for this สถานบริการ any more, so every month
    // it is asked about is missing.
    calls.auditMonths = [];
    // The agent's own position after the heartbeat has adopted the centre's
    // NULL - which is what happened at 05957 at 03:47 this morning, logged as
    // "ปรับ watermark ตามศูนย์กลาง". adoptCentralWatermark runs on the
    // heartbeat rather than inside run(), so the sequence is reproduced by
    // starting from the position that adoption leaves behind.
    reset(null);

    const result = await (await runner()).run({
      mode: "INCREMENTAL", from: null, to: "2024-03-31",
    });

    // It recollected rather than doing nothing.
    expect(calls.starts.length).toBeGreaterThan(0);
    const started = calls.starts.at(-1)!;

    // And it started at the floor, not at the oldest thing JHCIS holds.
    expect(started.from >= "2022-10-01").toBe(true);
    expect(started.from).not.toBe("2019-05-05");

    // The pre-floor rows were never collected. This is the assertion that
    // actually matters: 2019 and 2021 dispensing exists in this JHCIS and
    // stayed there.
    expect(result.recordsRead).toBeGreaterThan(0);
    const uploaded = calls.uploadedDates;
    expect(uploaded.every((d) => d >= "2022-10-01")).toBe(true);
    expect(uploaded).not.toContain("2019-05-05");
    expect(uploaded).not.toContain("2021-08-08");

    // No re-enrolment, no identity change: same agent, same facility.
    const credential = JSON.parse(readFileSync(resolve(workDir, "agent.config.json"), "utf8"));
    expect(credential.agentId).toBe("rec-agent");
    expect(credential.expectedPcucode).toBe(PCUCODE);
  }, 180_000);
});

it("uses one fresh manual batch across a restart and cleans superseded artifacts only after verified success", async () => {
  expect(available).toBe(true);
  reset("2024-03-01");
  calls.auditMonths = [{ month: "2024-03", rows: 1 }];
  const queue = new OfflineQueue(workDir);
  const store = new NormalSyncRecoveryStore(workDir);
  const oldRef = "SYNC-STALE-0427";
  const newerRef = "WEB-MANUAL-0427";
  const unrelatedRef = "SYNC-UNRELATED";
  const from = "2024-03-01";
  const to = "2024-03-31";
  const old = {
    batchRef: oldRef, pcucode: PCUCODE, sourceVersion: null,
    records: [{ visitNo: 3, drugCode: "D001", drugName: "Older snapshot", drugType: "01",
      quantity: 4, unit: null, unitCode: null, clinic: null, usageDate: "2024-03-10" }],
  };
  store.save({
    schemaVersion: 1, intent: "NORMAL", batchRef: oldRef, mode: "INCREMENTAL",
    rangeFrom: from, rangeTo: to, pcucode: PCUCODE, sourceVersion: null,
    recordsRead: 2, recordsSent: 2, verifiedThrough: to, phase: "UPLOADING", createdAt: new Date().toISOString(),
  });
  queue.enqueue({ ...old, sequence: 1 });
  queue.ack(queue.list().find((item) => item.batchRef === oldRef)!);
  queue.enqueue({ ...old, sequence: 2 });
  const unrelated = queue.enqueue({ ...old, batchRef: unrelatedRef, sequence: 1 });
  const receipt = resolve(workDir, "queue", "receipts", `${oldRef}__000001.json`);
  const manual = { mode: "MANUAL_RANGE" as const, from, to, explicitManual: true, manualBatchRef: newerRef };
  try {
    await expect((await runner()).run(manual)).rejects.toThrow("did not confirm supersession");
    expect(calls.uploads).toBe(0);
    expect(existsSync(receipt)).toBe(true);
    expect(store.deferred()[0]?.batchRef).toBe(oldRef);
    acknowledgeSupersession = true;
    expect(await (await runner()).run(manual)).toMatchObject({ batchRef: newerRef, pendingChunks: 0, accepted: 1 });
    expect(calls.starts.map((call) => call.batchRef)).toEqual([newerRef, newerRef]);
    expect(calls.completes.at(-1)).toMatchObject({ batchRef: newerRef, status: "COMPLETED" });
    expect(existsSync(receipt)).toBe(false);
    expect(store.load()).toBeNull();
    expect(store.deferred()).toEqual([]);
    expect(existsSync(unrelated)).toBe(true);
  } finally {
    acknowledgeSupersession = false;
    rmSync(unrelated, { force: true });
  }
}, 30_000);

it("replaces a wider stale batch with an exact narrow request and keeps parked rows out of scheduled and retry uploads", async () => {
  expect(available).toBe(true);
  reset("2024-02-20");
  calls.auditMonths = [{ month: "2024-03", rows: 1 }];
  const queue = new OfflineQueue(workDir);
  const store = new NormalSyncRecoveryStore(workDir);
  const oldRef = "SYNC-WIDER-001";
  const latest = "WEB-NARROW-001";
  store.save({
    schemaVersion: 1, intent: "NORMAL", batchRef: oldRef, mode: "INCREMENTAL",
    rangeFrom: "2024-02-01", rangeTo: "2024-03-31", pcucode: PCUCODE, sourceVersion: null,
    recordsRead: 1, recordsSent: 1, verifiedThrough: "2024-03-31", phase: "UPLOADING",
    createdAt: new Date().toISOString(),
  });
  const pending = queue.enqueue({
    batchRef: oldRef, sequence: 1, pcucode: PCUCODE, sourceVersion: null,
    records: [{ visitNo: 1, drugCode: "D001", drugName: "Parked fixture", drugType: "01",
      quantity: 10, unit: null, unitCode: null, clinic: null, usageDate: "2024-02-15" }],
  });
  const before = readFileSync(pending);
  acknowledgeSupersession = true;
  try {
    const result = await (await runner()).run({
      mode: "MANUAL_RANGE", from: "2024-03-10", to: "2024-03-10",
      explicitManual: true, manualBatchRef: latest,
    });
    expect(result).toMatchObject({ batchRef: latest, rangeFrom: "2024-03-10", rangeTo: "2024-03-10", accepted: 1 });
    expect(store.load()).toBeNull();
    expect(store.heldBatchRefs()).toEqual(new Set([oldRef]));
    expect(readFileSync(pending)).toEqual(before);
    expect(await (await runner()).flushQueue()).toEqual({ accepted: 0, rejected: 0, remaining: 0 });
    const scheduled = await (await runner()).run({
      mode: "INCREMENTAL", to: "2024-03-31", skipMatchingMonths: false,
    });
    expect(scheduled.batchRef).not.toBe(oldRef);
    expect(readFileSync(pending)).toEqual(before);
    expect(calls.uploadedDates).not.toContain("2024-02-15");
    expect(calls.starts.every(({ batchRef }) => batchRef !== oldRef)).toBe(true);
  } finally {
    acknowledgeSupersession = false;
  }
}, 30_000);

describe("ELIGIBLE_SOURCE_ROW_SQL", () => {
  it("is the negation of the ineligible rule", () => {
    expect(ELIGIBLE_SOURCE_ROW_SQL).toBe(`NOT ${INELIGIBLE_SOURCE_ROW_SQL}`);
  });
});

it("acknowledges only completed Central Verify and replays its acknowledgement after restart", async () => {
  expect(available).toBe(true);
  const instance = await runner();
  const token = "2026-12-11T10:00:00.000Z";
  const next = "2026-12-11T10:03:00.000Z";
  calls.verifyAcknowledgements.length = 0;
  const verification = vi.spyOn(instance, "verify");
  const result = { checked: 1, mismatched: [], unresolved: [], repaired: 0, skipped: null };
  try {
    verification.mockResolvedValueOnce({ ...result, checked: 0, skipped: "PAUSED" })
      .mockResolvedValueOnce({ ...result, unresolved: [{ month: "2024-03", central: 0, jhcis: 1 }] })
      .mockRejectedValueOnce(new Error("fixture interruption"))
      .mockResolvedValueOnce(result);
    expect(await instance.verifyRequested(token)).toBe(false);
    expect(await instance.verifyRequested(token)).toBe(false);
    await expect(instance.verifyRequested(token)).rejects.toThrow("fixture interruption");
    await instance.heartbeat("ONLINE", undefined, undefined, true);
    expect(calls.verifyAcknowledgements).toEqual([undefined]);
    expect(await instance.verifyRequested(token)).toBe(true);
    await instance.heartbeat("ONLINE"); // Tray/sync heartbeat does not report the worker's Verify acknowledgement.
    expect(calls.verifyAcknowledgements.at(-1)).toBeUndefined();
    // No ack from a pre-extension server. The same persisted result survives a restart.
    const restarted = await runner();
    const replay = vi.spyOn(restarted, "verify");
    try {
      await restarted.heartbeat("ONLINE", undefined, undefined, true);
      expect(calls.verifyAcknowledgements.at(-1)).toBe(token);
      remoteVerifyRequestId = token;
      await restarted.heartbeat("ONLINE", undefined, undefined, true);
      expect(await restarted.verifyRequested(token)).toBe(true);
      expect(replay).not.toHaveBeenCalled();
      remoteVerifyRequestId = next;
      const response = await restarted.heartbeat("ONLINE", undefined, undefined, true);
      expect(response.verifyRequestId).toBe(next);
      expect(calls.verifyAcknowledgements.at(-1)).toBe(token);
      await restarted.heartbeat("ONLINE", undefined, undefined, true);
      expect(calls.verifyAcknowledgements.at(-1)).toBeUndefined();
      expect(await restarted.verifyRequested(token)).toBe(true);
      expect(replay).not.toHaveBeenCalled();
    } finally {
      replay.mockRestore();
    }
  } finally {
    verification.mockRestore();
    remoteVerifyRequestId = undefined;
  }
}, 45_000);
describe("normal extraction and restart using synthetic source pages", () => {
  const window = { mode: "MANUAL_RANGE" as const, from: "2024-03-01", to: "2024-03-31" };
  const row = (visitNo: number, quantity = 1) => ({
    visitNo, quantity, drugCode: "D001", drugName: "Fixture", drugType: "01", unit: null,
    unitCode: null, clinic: null, usageDate: "2024-03-10",
  });
  it.each([
    ["insert", [row(1), row(2)], [row(1), row(2), row(3)]],
    ["delete", [row(1), row(2)], [row(1)]],
    ["update", [row(1), row(2)], [row(1, 4), row(2)]],
    ["empty", [row(1)], []],
  ])("reconciles the streamed rows after a synthetic %s between count and stream",
    async (_change, initial, next) => {
      expect(available).toBe(true);
      const instance = await runner();
      const { UsageExtractor } = await import("../agent/src/jhcis/extractor");
      let rows = initial;
      const count = vi.spyOn(UsageExtractor.prototype, "countUsage").mockImplementation(async () => {
        const estimate = rows.length;
        rows = next;
        return estimate;
      });
      const stream = vi.spyOn(UsageExtractor.prototype, "streamUsage").mockImplementation(async function* () {
        if (rows.length) yield rows;
      });
      reset("2024-02-20");
      try {
        const result = await instance.run(window);
        expect(result).toMatchObject({ recordsRead: initial.length, recordsSent: next.length,
          reconciliation: { expected: next.length, gap: 0 } });
        expect(calls.completes.at(-1)?.status).toBe("COMPLETED");
      } finally {
        count.mockRestore();
        stream.mockRestore();
      }
    });

  it("does not infer EOF after extraction interruption or pause before the final page", async () => {
    expect(available).toBe(true);
    const first = await runner();
    const { UsageExtractor } = await import("../agent/src/jhcis/extractor");
    const store = new NormalSyncRecoveryStore(workDir);
    reset("2024-02-20");
    const stream = vi.spyOn(UsageExtractor.prototype, "streamUsage").mockImplementationOnce(async function* () {
      yield [row(1)];
      throw new Error("Synthetic interrupted stream");
    }).mockImplementationOnce(async function* () {
      yield [row(1)];
      writeFileSync(resolve(workDir, "state.json"), JSON.stringify({ ...state(), syncControlState: "PAUSED" }));
      yield [row(2)];
    });
    try {
      await expect(first.run(window)).rejects.toThrow("Synthetic interrupted stream");
      expect(store.load()?.extraction).toBeUndefined();
      expect(calls.completes).toHaveLength(0);
      const batchRef = store.load()?.batchRef;
      await (await runner()).run(window);
      expect(store.load()?.extraction).toBeUndefined();
      expect(calls.completes).toHaveLength(0);
      writeFileSync(resolve(workDir, "state.json"), JSON.stringify({ ...state(), syncControlState: "RUNNING" }));
      expect(await (await runner()).run(window)).toMatchObject({ batchRef, recordsSent: 1 });
      expect(calls.completes).toHaveLength(1);
    } finally {
      stream.mockRestore();
    }
  });

  it("resumes from durable chunks after pause in upload and after completion-response loss", async () => {
    expect(available).toBe(true);
    const first = await runner();
    const { CentralApiError, CentralClient } = await import("../agent/src/central/client");
    const { UsageExtractor } = await import("../agent/src/jhcis/extractor");
    const { JhcisConnection } = await import("../agent/src/jhcis/connection");
    const store = new NormalSyncRecoveryStore(workDir);
    const originalUpload = CentralClient.prototype.upload;
    const originalComplete = CentralClient.prototype.completeSync;
    reset("2024-02-20");
    const upload = vi.spyOn(CentralClient.prototype, "upload").mockImplementation(async function (this: InstanceType<typeof CentralClient>, body) {
      const result = await originalUpload.call(this, body);
      if (body.records.length) {
        writeFileSync(resolve(workDir, "state.json"), JSON.stringify({ ...state(), syncControlState: "PAUSED" }));
      }
      return result;
    });
    const stream = vi.spyOn(UsageExtractor.prototype, "streamUsage");
    try {
      await first.run(window);
      expect(calls.uploads).toBe(1);
      expect(store.load()?.extraction).toMatchObject({ rows: 1, finalSequence: 1 });
      expect(calls.completes).toHaveLength(0);
      expect(state().lastSyncedVisitDate).toBe("2024-02-20");
      upload.mockRestore();
      writeFileSync(resolve(workDir, "state.json"), JSON.stringify({ ...state(), syncControlState: "RUNNING" }));
      const complete = vi.spyOn(CentralClient.prototype, "completeSync").mockImplementationOnce(async function (this: InstanceType<typeof CentralClient>, body) {
        await originalComplete.call(this, body);
        throw new CentralApiError(409, "FIXTURE_RESPONSE_LOST", "Simulated lost completion response");
      });
      try {
        await expect((await runner()).run(window)).rejects.toThrow("Simulated lost completion response");
        expect(store.load()?.phase).toBe("COMPLETING");
        expect(state().lastSyncedVisitDate).toBe("2024-02-20");
      } finally {
        complete.mockRestore();
      }
      const sourceUnavailable = vi.spyOn(JhcisConnection.prototype, "assertSafeCharset")
        .mockRejectedValue(new Error("Source unavailable during completion replay"));
      try {
        await (await runner()).run(window);
        expect(sourceUnavailable).not.toHaveBeenCalled();
      } finally {
        sourceUnavailable.mockRestore();
      }
      expect(stream).toHaveBeenCalledTimes(1);
      expect(calls.uploads).toBe(1);
      expect(calls.completes).toHaveLength(2);
      expect(calls.completes[1]).toEqual(calls.completes[0]);
      expect(state().lastSyncedVisitDate).toBe("2024-03-31");
      expect(store.load()).toBeNull();
    } finally {
      upload.mockRestore();
      stream.mockRestore();
    }
  });

  it("re-reads after losing EOF evidence even if the final upload reached Central", async () => {
    expect(available).toBe(true);
    const instance = await runner();
    const { UsageExtractor } = await import("../agent/src/jhcis/extractor");
    const store = new NormalSyncRecoveryStore(workDir);
    const originalSave = NormalSyncRecoveryStore.prototype.save;
    const stream = vi.spyOn(UsageExtractor.prototype, "streamUsage");
    const save = vi.spyOn(NormalSyncRecoveryStore.prototype, "save").mockImplementation(function (this: NormalSyncRecoveryStore, value) {
      if (value.extraction) throw new Error("Synthetic crash before publishing extraction evidence");
      originalSave.call(this, value);
    });
    reset("2024-02-20");
    try {
      await expect(instance.run(window)).rejects.toThrow("Synthetic crash before publishing extraction evidence");
      expect(calls.uploads).toBe(1);
      expect(store.load()?.extraction).toBeUndefined();
      expect(calls.completes).toHaveLength(0);
      save.mockRestore();
      await (await runner()).run(window);
      expect(stream).toHaveBeenCalledTimes(2);
      expect(calls.uploads).toBe(1);
      expect(calls.completes).toHaveLength(1);
    } finally {
      save.mockRestore();
      stream.mockRestore();
    }
  });
});
