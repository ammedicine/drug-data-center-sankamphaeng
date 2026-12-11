#!/usr/bin/env node
/**
 * sdc-agent CLI.
 *
 *   sdc-agent doctor                 ตรวจการเชื่อมต่อ + schema JHCIS (ไม่ต้อง enroll)
 *   sdc-agent enroll --token <TOKEN> ลงทะเบียน Agent กับ Central
 *   sdc-agent sync [--mode ...]      ซิงก์หนึ่งรอบ
 *   sdc-agent retry                  ส่งข้อมูลที่ค้างในคิวใหม่
 *   sdc-agent run                    ทำงานต่อเนื่อง (heartbeat + ซิงก์ตามรอบ)
 *   sdc-agent status                 สรุปสถานะในเครื่อง
 */
import {
  AGENT_VERSION,
  centralApiUrl,
  dataDir,
  installationId,
  jhcisConfig,
  loadCredential,
  loadJhcisOverride,
  loadSettings,
  loadState,
  loadStatus,
  machineHostname,
  saveCredential,
  saveJhcisOverride,
  saveSettings,
  statusWriteStats,
  writeStatus,
} from "./config";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { userInfo } from "node:os";
import { isSupersedableRecoveryError } from "@shared/sync-control";

import { CentralClient } from "./central/client";
import { JhcisConnection, UnsafeJhcisCharsetError } from "./jhcis/connection";
import { UsageExtractor } from "./jhcis/extractor";
import { SchemaInspector } from "./jhcis/schema-inspector";
import { log } from "./logger";
import { SyncLockedError, WorkerAlreadyRunningError, acquireWorkerLock, withSyncLock } from "./lock";
import {
  dailyOffsetSeconds,
  intervalOffsetSeconds,
  nextScheduledRun,
  updateCheckStartTime,
} from "./schedule";
import { OfflineQueue } from "./queue/queue";
import { syncPaused } from "./control";
import { NormalSyncRecoveryStore } from "./recovery";
import { nextBatchRef, SyncRunner, type SyncMode } from "./sync";
import { adoptHistoricalBackfill, type HistoricalBackfillContext } from "./historical-backfill";
import { CLOCK_CHECK_MIN_INTERVAL_MS, CLOCK_SYNC_COOLDOWN_MS, healClock } from "./clock";
import {
  readUpdaterTaskHealth,
  relaunchTrayForConsoleUser,
  repairUpdaterTask,
  runningAsSystem,
  runUpdateEngine,
  updaterTaskNeedsRepair,
} from "./updater";
import { updateTaskDefinition, updateTaskXml } from "./task-definition";
import {
  isTerminal,
  loadUpdateCommand,
  reconcileUpdateCommandAfterRestart,
  saveUpdaterTaskHealth,
} from "./update-command";

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return undefined;
  const value = process.argv[index + 1];
  return value && !value.startsWith("--") ? value : "true";
}

function has(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

const mark = (ok: boolean) => (ok ? "FOUND" : "NOT FOUND");

/** JHCIS connectivity + schema report (JHCIS_INTEGRATION section 8). */
async function doctor(): Promise<void> {
  const db = new JhcisConnection();
  try {
    console.log("## JHCIS Connection\n");
    console.log(`Target: ${db.describe()}`);
    await db.ping();
    console.log("Status: CONNECTED\n");

    const inspector = new SchemaInspector(db);
    let inspected;
    try {
      inspected = await inspector.inspect();
    } catch (error) {
      // The one failure a diagnostic tool must explain rather than re-throw:
      // somebody running `agent doctor` because Thai looks wrong needs to be
      // told that is exactly what was found, and what the session ended up on.
      if (error instanceof UnsafeJhcisCharsetError) {
        console.log("## ชุดอักขระ");
        console.log(`สถานะ: UNSAFE_JHCIS_CHARSET`);
        console.log(`client: ${error.report.client}`);
        console.log(`connection: ${error.report.connection}`);
        console.log(`results: ${error.report.results}`);
        console.log(`MySQL version: ${error.report.version}`);
        console.log(`
${error.message}`);
        process.exitCode = 1;
        return;
      }
      throw error;
    }
    const { report, mapping } = inspected;

    console.log("## Database");
    console.log(`MySQL version: ${report.mysqlVersion}`);
    console.log(`JHCIS version: ${report.jhcisVersion ?? "ตรวจไม่พบ (ไม่มีตารางเวอร์ชัน)"}`);
    console.log(`pcucode: ${report.pcucode ?? "ตรวจไม่พบ"}`);
    console.log(`สถานบริการ: ${report.facilityName ?? "-"}\n`);

    console.log("## Schema");
    for (const [table, found] of Object.entries(report.tables)) {
      console.log(`${table}: ${mark(found)}`);
    }
    console.log("\n## cdrug");
    for (const [column, found] of Object.entries(report.columns.cdrug ?? {})) {
      console.log(`${column}: ${mark(found)}`);
    }
    console.log("\n## visitdrug");
    for (const [column, found] of Object.entries(report.columns.visitdrug ?? {})) {
      console.log(`${column}: ${mark(found)}`);
    }

    console.log("\n## Mapping ที่ใช้จริง");
    console.log(`จำนวนจ่าย  -> ${report.mapping.quantityColumn ?? "ไม่พบ"}`);
    console.log(`หน่วยนับ   -> ${report.mapping.unitColumn ?? "ไม่พบ"}`);
    console.log(`วันที่จ่าย -> ${report.mapping.dateColumn}`);

    console.log("\n## Capabilities");
    for (const [name, value] of Object.entries(report.capabilities)) {
      console.log(`${name}: ${value ? "yes" : "no"}`);
    }

    if (report.dataQuality) {
      const { visitDrugRows, orphanVisitDrugRows } = report.dataQuality;
      console.log("\n## ความครบถ้วนของข้อมูล visitdrug");
      console.log(`รายการจ่ายยาทั้งหมด: ${visitDrugRows.toLocaleString("th-TH")}`);
      console.log(
        `ไม่มี visit คู่กันแล้ว: ${orphanVisitDrugRows.toLocaleString("th-TH")}` +
          " (ยังถูกดึงและส่งขึ้นศูนย์กลาง โดยใช้วันที่จาก dateupdate)",
      );
      console.log(
        `ดึงได้ทั้งหมด: ${visitDrugRows.toLocaleString("th-TH")} / ${visitDrugRows.toLocaleString("th-TH")} รายการ`,
      );
    }

    if (report.warnings.length) {
      console.log("\n## คำเตือน");
      for (const warning of report.warnings) console.log(`- ${warning}`);
    }

    if (mapping && report.pcucode) {
      const extractor = new UsageExtractor(db, mapping);
      const [min, max] = await Promise.all([
        extractor.minUsageDate(report.pcucode),
        extractor.maxUsageDate(report.pcucode),
      ]);
      console.log(`\n## ข้อมูลที่มี\nช่วงวันที่: ${min ?? "-"} ถึง ${max ?? "-"}`);

      if (max) {
        const from = new Date(new Date(`${max}T00:00:00Z`).getTime() - 6 * 86_400_000)
          .toISOString()
          .slice(0, 10);
        const count = await extractor.countUsage(report.pcucode, from, max);
        console.log(`รายการจ่ายยา ${from} ถึง ${max}: ${count.toLocaleString("th-TH")} รายการ`);

        // Sample rows contain no patient identity (JHCIS_INTEGRATION section 26).
        console.log("\n## ตัวอย่างข้อมูล (5 แถวแรก)");
        for await (const page of extractor.streamUsage(report.pcucode, from, max, 5)) {
          for (const row of page.slice(0, 5)) {
            console.log(
              `${row.usageDate}  visitno=${row.visitNo}  ${row.drugCode}  ` +
                `${(row.drugName ?? "").slice(0, 28).padEnd(28)}  qty=${row.quantity} ${row.unit ?? ""}`,
            );
          }
          break;
        }
      }
    }

    const credential = loadCredential();
    console.log("\n## Agent");
    console.log(`version: ${AGENT_VERSION}`);
    console.log(`enrolled: ${credential ? `yes (${credential.facilityCode})` : "no"}`);
    if (credential && report.pcucode && credential.expectedPcucode !== report.pcucode) {
      console.log(
        `!! pcucode ไม่ตรงกัน: JHCISDB=${report.pcucode} แต่ลงทะเบียนไว้เป็น ${credential.expectedPcucode}`,
      );
    }
    console.log(`คิวค้างส่ง: ${new OfflineQueue(dataDir()).count("PENDING")} chunk`);
  } finally {
    await db.close();
  }
}

async function enroll(): Promise<void> {
  const token = arg("token");
  if (!token || token === "true") throw new Error("ต้องระบุ --token <ENROLLMENT_TOKEN>");
  const url = arg("url") ?? centralApiUrl();

  const db = new JhcisConnection();
  let pcucode: string | null = null;
  try {
    pcucode = await new SchemaInspector(db).detectPcucode();
  } catch (error) {
    log.warn("อ่าน pcucode จาก JHCISDB ไม่ได้ ระบบจะให้ Central ตรวจสอบแทน", {
      error: error instanceof Error ? error.message : String(error),
    });
  } finally {
    await db.close();
  }

  const client = new CentralClient(url);
  const result = await client.enroll({
    token,
    hostname: machineHostname(),
    installationId: installationId(),
    pcucode,
  });

  saveCredential({
    agentId: result.agentId,
    keyId: result.keyId,
    secret: result.secret,
    centralApiUrl: url,
    facilityId: result.facility.id,
    facilityCode: result.facility.code,
    facilityName: result.facility.name,
    expectedPcucode: result.facility.pcucode,
    installationId: installationId(),
    syncIntervalMinutes: result.syncIntervalMinutes,
    reprocessDays: result.reprocessDays,
    enrolledAt: new Date().toISOString(),
  });

  console.log(`ลงทะเบียนสำเร็จกับ ${result.facility.code} · ${result.facility.name}`);
  console.log(`pcucode ที่ผูกไว้: ${result.facility.pcucode}`);
  console.log("credential ถูกบันทึกไว้ที่ agent.config.json (อย่าแชร์ไฟล์นี้)");
}

async function sync(): Promise<void> {
  const from = arg("from") ?? null;
  const to = arg("to") ?? null;
  if (Boolean(from) !== Boolean(to)) throw new Error("Specify both --from and --to");
  const mode = (arg("mode") ?? (from ? "MANUAL_RANGE" : "INCREMENTAL")).toUpperCase() as SyncMode;
  const runner = new SyncRunner();
  try {
    await runner.heartbeat("SYNCING");
    const result = await withSyncLock("sync (manual)", () =>
      runner.run({
        mode,
      from,
      to,
      explicitManual: mode !== "RETRY",
      dryRun: has("dry-run"),
      }),
    );
    console.log(
      `${result.batchRef}: จำนวนแถวที่ส่ง ${result.recordsSent} · ` +
        `บันทึก ${result.accepted} · ปฏิเสธ ${result.rejected} · ค้าง ${result.pendingChunks} chunk`,
    );

    const check = result.reconciliation;
    if (check) {
      console.log(
        `ตรวจสอบชุดซิงก์: อ่านได้ ${check.expected} · ศูนย์กลางรับ ${check.central} · ` +
          `ปฏิเสธ ${check.rejected} · ขาด ${check.gap}`,
      );
      if (check.repairedMonths.length) {
        console.log(
          `  ซิงก์ซ้ำอัตโนมัติ ${check.repairedMonths.length} เดือน (${check.repairedMonths.join(", ")})`,
        );
      }
      if (check.gap > 0) console.log("  ยังขาดข้อมูล ระบบจะพยายามใหม่รอบถัดไป");
    }
    await runner.heartbeat(result.pendingChunks ? "ERROR" : "ONLINE");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // A run that ended in an error must not leave SUCCESS on screen from the
    // run before it - including when it failed before it started, which is
    // what a heartbeat failure is.
    writeStatus({ phase: "error", syncPhase: "ERROR", lastError: message });
    await new SyncRunner().heartbeat("ERROR", message).catch(() => undefined);
    throw error;
  }
}

/** Compares JHCIS with the central database and re-sends whatever is missing. */
async function verify(): Promise<void> {
  const runner = new SyncRunner();
  const result = await withSyncLock("verify (manual)", () =>
    runner.verify({
      from: arg("from") ?? null,
    to: arg("to") ?? null,
    repair: !has("check-only"),
    }),
  );

  if (result.skipped === "PAUSED") {
    // Never "complete": nothing was compared. Somebody preparing a reset has
    // to be able to tell "checked and correct" from "not checked at all".
    console.log("ข้ามการตรวจสอบ เนื่องจาก Agent ถูกหยุดโดยผู้ดูแลระบบ");
    console.log("ยังไม่ทราบความครบถ้วนของข้อมูล เพราะไม่ได้ตรวจสอบเดือนใดเลย");
    return;
  }

  console.log(`ตรวจสอบ ${result.checked} เดือน`);
  if (!result.mismatched.length) {
    console.log("ยอดรายเดือนตรงกัน ยังไม่ได้ยืนยันข้อมูลรายรายการ");
    return;
  }
  console.log(`พบเดือนที่ข้อมูลไม่ตรงกัน ${result.mismatched.length} เดือน:`);
  for (const row of result.mismatched.slice(0, 24)) {
    console.log(`  ${row.month}  JHCIS ${row.jhcis}  ศูนย์กลาง ${row.central}`);
  }
  if (has("check-only")) {
    console.log("(โหมดตรวจอย่างเดียว ไม่ได้ส่งข้อมูลซ้ำ)");
    return;
  }

  console.log(`ส่งข้อมูลซ่อมแล้ว ${result.repaired} รายการ`);
  if (result.unresolved.length) {
    console.log(
      `
ยอดรายเดือนยังต่างกัน ${result.unresolved.length} เดือน ไม่มีการลบข้อมูล`,
    );
    for (const row of result.unresolved) {
      const surplus = row.central > row.jhcis ? " (ศูนย์กลางมีรายการมากกว่า JHCIS)" : "";
      console.log(`  ${row.month}  JHCIS ${row.jhcis}  ศูนย์กลาง ${row.central}${surplus}`);
    }
  }
}

async function retry(): Promise<void> {
  const queue = new OfflineQueue(dataDir());
  const runner = new SyncRunner();
  await withSyncLock("retry (manual)", async () => {
    const held = new NormalSyncRecoveryStore(dataDir()).heldBatchRefs();
    const moved = queue.requeueFailed(held);
    if (queue.list("PENDING").some((chunk) => !held.has(chunk.batchRef))) {
      const recovered = await runner.run({ mode: "RETRY" });
      console.log(
        `นำกลับเข้าคิว ${moved} chunk · batch ${recovered.batchRef} · ` +
          `บันทึกสำเร็จ ${recovered.accepted} · ปฏิเสธ ${recovered.rejected} · ` +
          `ค้าง ${recovered.pendingChunks}`,
      );
      return;
    }
    const result = await runner.flushQueue();
    console.log(
      `นำกลับเข้าคิว ${moved} chunk · บันทึกสำเร็จ ${result.accepted} · ปฏิเสธ ${result.rejected} · ค้าง ${result.remaining}`,
    );

    // Anything that failed permanently is usually a chunk whose batch the server
    // has already closed; move it to a fresh batch rather than leaving it parked.
    const recovery = await runner.recoverOrphanChunks();
    if (recovery.recovered) {
      console.log(`กู้ข้อมูลที่ค้าง ${recovery.recovered} รายการ ผ่านรอบใหม่ ${recovery.batchRef}`);
    }
  });
}

/**
 * Long-running mode: heartbeat, scheduled sync, and "Sync Now" requests that
 * arrive on the heartbeat response. The desktop app runs this as a child
 * process; it can also be run headless as a Windows service.
 *
 * Scheduling comes from data/settings.json (owned by the operator through the
 * desktop app) and falls back to the interval the central server approved.
 */
async function run(): Promise<void> {
  // One worker per data directory, for the whole life of the process.
  //
  // A tray that is closed while its worker is syncing leaves the worker
  // orphaned, and the next tray starts another one. Both would then heartbeat
  // and both would schedule, which makes the fleet page disagree with itself
  // and doubles every request the clinic sends. The second one stops here.
  //
  // Scoped to the data directory: fifteen สถานบริการ have fifteen of them, and
  // the test harness runs fifteen workers on one machine.
  let releaseWorkerLock: () => void;
  try {
    releaseWorkerLock = acquireWorkerLock();
  } catch (error) {
    if (error instanceof WorkerAlreadyRunningError) {
      log.warn("worker already running for data directory", {
        pid: error.holder.pid,
        startedAt: error.holder.startedAt,
      });
      console.log(error.message);
      return;
    }
    throw error;
  }
  const releaseOnExit = () => {
    try {
      releaseWorkerLock();
    } catch {
      /* nothing useful to do while exiting */
    }
  };
  process.on("exit", releaseOnExit);

  const runner = new SyncRunner();
  const credential = loadCredential();
  if (!credential) throw new Error("ยังไม่ได้ลงทะเบียน Agent (sdc-agent enroll)");

  // Every agent gets its own slot within the schedule, derived from this id,
  // so a district that all syncs "every hour" does not arrive at once.
  const agentId = credential.agentId;

  let stopping = false;
  let running = false;
  /** clock times already fired today, so a daily time runs once per day */
  const firedToday = new Set<string>();
  let lastIntervalRun = 0;

  const shutdown = () => {
    stopping = true;
    log.info("agent stopping");
    writeStatus({ phase: "idle", message: "หยุดทำงานแล้ว" });
    setTimeout(() => process.exit(0), 500);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  /**
   * Last resort for a failure nothing expected.
   *
   * Not a way to keep running through anything: an unknown rejection can leave
   * the process in a state nobody reasoned about, and carrying on from there is
   * how a machine reports healthy while doing something wrong. The known
   * transient failures - a status file that could not be renamed, a database
   * that stopped answering - are handled where they happen and never reach
   * this.
   *
   * So this records what happened somewhere an operator can find it, then
   * exits deliberately. The tray notices its worker is gone and starts a fresh
   * one, which is a state we can reason about.
   */
  let exiting = false;
  const fatal = (kind: string) => (error: unknown) => {
    if (exiting) return; // never recurse through our own handler
    exiting = true;
    const message = error instanceof Error ? error.message : String(error);
    log.error("worker stopping after an unexpected failure", { kind, error: message });
    writeStatus({ phase: "error", syncPhase: "ERROR", lastError: message });
    setTimeout(() => process.exit(1), 250);
  };
  process.on("unhandledRejection", fatal("unhandledRejection"));
  process.on("uncaughtException", fatal("uncaughtException"));

  /**
   * Checks this PC's clock and asks Windows to fix it, at most so often.
   *
   * Rate limited because the situations that call it - a refused heartbeat, a
   * machine waking up, a network coming back - can arrive together, and asking
   * an unauthenticated endpoint what the time is on every one of them would be
   * its own small denial of service. After the repair attempts are exhausted
   * it backs off for half an hour: Windows Time either has a source or it does
   * not, and a person has to look.
   */
  let clockCheckedAt = 0;
  let clockCooldownUntil = 0;
  const maybeHealClock = async (reason: string): Promise<void> => {
    const now = Date.now();
    if (now < clockCooldownUntil) return;
    if (now - clockCheckedAt < CLOCK_CHECK_MIN_INTERVAL_MS) return;
    clockCheckedAt = now;

    try {
      writeStatus({ clockState: "SYNCING" });
      const { reading, attempts } = await healClock(credential.centralApiUrl);
      writeStatus({
        clockState: reading.state,
        clockSkewSeconds: reading.skewSeconds,
        lastClockCheckAt: reading.checkedAt,
      });
      if (reading.state === "CLOCK_SYNC_FAILED") clockCooldownUntil = Date.now() + CLOCK_SYNC_COOLDOWN_MS;
      if (reading.state === "HEALTHY" && attempts > 0) {
        // The next heartbeat will now be signed with a timestamp Central
        // accepts, so it recovers on its own; nothing here re-enrols anything.
        log.info("เวลาเครื่องถูกต้องแล้ว จะเชื่อมต่อศูนย์กลางใหม่เอง", { reason });
      }
    } catch (error) {
      // Cannot even ask what the time is - that is a network problem, and the
      // ordinary connection handling already reports it.
      log.warn("ตรวจเวลากับศูนย์กลางไม่สำเร็จ", {
        reason,
        error: error instanceof Error ? error.message : String(error),
      });
      writeStatus({ clockState: "UNKNOWN" });
    }
  };

  const safeHeartbeat = async (
    state: "ONLINE" | "SYNCING" | "ERROR",
    error?: string,
    syncRanAt?: string,
  ) => {
    try {
      const config = await runner.heartbeat(state, error, syncRanAt, true);
      writeStatus({ centralConnected: true });
      return config;
    } catch (heartbeatError) {
      const message =
        heartbeatError instanceof Error ? heartbeatError.message : String(heartbeatError);
      log.warn("heartbeat failed", { error: message });
      writeStatus({ centralConnected: false, lastError: message });
      // A refusal because this PC's clock is out of the replay window is the
      // one authentication failure that fixes itself, so it is the one worth
      // acting on rather than only reporting.
      if (loadStatus().centralState === "CLOCK_SKEW") void maybeHealClock("heartbeat refused");
      return null;
    }
  };

  const runOnce = async (
    reason: string,
    window?: { from: string; to: string },
    historicalBackfill?: HistoricalBackfillContext,
    manualBatchRef?: string,
  ) => {
    if (stopping || running) return;
    running = true;
    try {
      log.info("sync triggered", { reason, ...(window ?? {}) });
      await safeHeartbeat("SYNCING");
      // A window asked for from the web is read exactly as given, even where
      // the agent believes it already delivered those days - that is the whole
      // point of asking for it.
      // The in-process `running` flag guards this worker against itself; the
      // lock guards it against the tray, which starts sync in its own process.
      const result = await withSyncLock(`sync (${reason})`, () =>
        runner.run(
          window
            ? { mode: "MANUAL_RANGE", from: window.from, to: window.to, historicalBackfill,
              explicitManual: !historicalBackfill && reason === "central request", manualBatchRef }
            : { mode: "INCREMENTAL", explicitManual: reason === "central request", manualBatchRef },
        ),
      );
      // Reports that a run happened, so an operator's "sync now" is counted
      // even when there was nothing to carry.
      await safeHeartbeat(
        result.pendingChunks ? "ERROR" : "ONLINE",
        undefined,
        new Date().toISOString(),
      );
    } catch (error) {
      if (error instanceof SyncLockedError) {
        // The tray started a sync by hand while the schedule came due. Skip
        // this tick rather than reporting a failure: nothing is wrong, and the
        // next tick will find the pipeline free.
        log.info("skipping this tick, a sync is already running", {
          holder: error.holder.label,
        });
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      log.error("scheduled sync failed", { error: message });
      // A failed run must not stop the agent: the queue keeps whatever was read
      // and the next tick (or a manual retry) picks up from there.
      writeStatus({
        phase: "error",
        syncPhase: "ERROR",
        lastError: message,
        message: "ซิงก์ไม่สำเร็จ",
      });
      await safeHeartbeat("ERROR", message);
    } finally {
      running = false;
    }
  };

  // Settle any update this process inherited: an install that completed is
  // SUCCESS now, and the first heartbeat carries it to the centre.
  reconcileUpdateCommandAfterRestart();

  const settings = loadSettings();
  log.info("agent started", {
    facility: credential.facilityCode,
    autoSyncEnabled: settings.autoSyncEnabled,
    syncIntervalMinutes: settings.syncIntervalMinutes,
    dailyTimes: settings.dailyTimes,
  });
  writeStatus({ phase: "idle", message: "พร้อมทำงาน", lastError: null });

  await safeHeartbeat("ONLINE");

  // One ticker drives everything so settings changes take effect without a
  // restart: the file is re-read on every tick.
  const TICK_MS = 30_000;
  let lastHeartbeat = Date.now();
  let verifyRetry: { request: string | null; after: number } | undefined;

  setInterval(() => {
    // Every rejection is caught here. An unhandled one inside a `void`
    // async call ends the Node process by default, and that is how a
    // failed status write - a file rename losing a race with a virus
    // scanner - took a whole agent down with it.
    void (async () => {
      try {
        await tick();
      } catch (error) {
        // Unexpected: the known transient failures are handled where they
        // happen. Report it and carry on rather than exiting, because the
        // next tick is thirty seconds away and usually succeeds.
        log.error("scheduler tick failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    })();
  }, TICK_MS);

  /**
   * Says out loud when the status file could not be written.
   *
   * writeStatus never throws - a failed rename must not take a worker down -
   * so a machine where every write is being refused looks identical to a
   * healthy one until the screen goes stale and the watchdog starts killing a
   * process that is doing nothing wrong. Reported only when the count has
   * moved, so a quiet machine stays quiet.
   */
  let reportedStatusWriteFailures = 0;
  const reportStatusWrites = () => {
    if (statusWriteStats.failures <= reportedStatusWriteFailures) return;
    reportedStatusWriteFailures = statusWriteStats.failures;
    log.warn("เขียนไฟล์สถานะไม่สำเร็จ หน้าจออาจไม่ตรงกับความจริง", {
      failures: statusWriteStats.failures,
      retries: statusWriteStats.retries,
      lastError: statusWriteStats.lastError,
    });
  };

  async function tick(): Promise<void> {
      if (stopping) return;
      // Written first and unconditionally: this is what tells the tray the
      // worker is still making its rounds, and it must not depend on
      // anything that can hang - not JHCIS, not Central, not a sync.
      writeStatus({ lastWorkerTickAt: new Date().toISOString() });
      reportStatusWrites();
      const current = loadSettings();
      const now = new Date();

      // Seconds, not minutes: this is how quickly the web learns that an
      // agent is alive, that JHCIS came back, or that a sync finished. A
      // settings.json from an older Agent has no heartbeatSeconds, so its
      // minutes are converted rather than ignored.
      const heartbeatEvery = Math.max(
        10,
        current.heartbeatSeconds ?? (current.heartbeatMinutes ?? 1) * 60,
      );
      const heartbeatDue = Date.now() - lastHeartbeat >= heartbeatEvery * 1000;
      if (heartbeatDue) {
        lastHeartbeat = Date.now();
        const previous = loadStatus();
        const recoveryError = previous.batchRef &&
          isSupersedableRecoveryError(previous.lastError, previous.batchRef) ? previous.lastError : null;
        const config = await safeHeartbeat(running ? "SYNCING" : recoveryError ? "ERROR" : "ONLINE",
          running ? undefined : recoveryError ?? undefined);
        // "Sync Now" pressed in the web app: central cannot reach into this
        // LAN, so the request rides back on the heartbeat response.
        // "ตรวจสอบความครบถ้วน" is a heavier request than a plain sync: it
        // compares monthly counts and reprocesses windows with a deficit.
        if (config?.historicalBackfill) {
          const context = adoptHistoricalBackfill(config.historicalBackfill, nextBatchRef);
          await runOnce(
            `historical backfill ${context.requestId}`,
            { from: context.from, to: context.to },
            context,
          );
          return;
        }
        if (config?.manualSyncBatchRef || config?.syncRequested) {
          const from = config.syncRequestedFrom;
          const to = config.syncRequestedTo;
          await runOnce("central request", from && to ? { from, to } : undefined, undefined,
            config.manualSyncBatchRef ?? undefined);
          return;
        }
        if (config?.verifyRequested && !running && !stopping && !syncPaused() &&
          (!verifyRetry || verifyRetry.request !== (config.verifyRequestId ?? null) || Date.now() >= verifyRetry.after)) {
          running = true;
          verifyRetry = { request: config.verifyRequestId ?? null, after: Date.now() + 5 * 60_000 };
          try {
            log.info("verify requested by an operator");
            await withSyncLock("verify (central request)", () => runner.verifyRequested(config.verifyRequestId));
          } catch (error) {
            if (error instanceof SyncLockedError) return;
            const message = error instanceof Error ? error.message : String(error);
            log.error("verify failed", { error: message });
            writeStatus({ phase: "error", syncPhase: "ERROR", lastError: message });
          } finally {
            running = false;
          }
          return;
        }
      }

      if (!current.autoSyncEnabled) {
        // Nothing is scheduled, so the published time must say so. Leaving the
        // last one in place would have the screen counting down to a run that
        // is never going to happen.
        writeStatus({ nextSyncAt: null });
        return;
      }

      const clock = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
      const dayKey = now.toISOString().slice(0, 10);
      for (const time of current.dailyTimes) {
        const marker = `${dayKey} ${time}`;
        if (time !== clock || firedToday.has(marker)) continue;
        // The operator's time is kept; the offset only moves the run within
        // that minute, so twenty clinics set to 08:00 do not all arrive in the
        // same second.
        const offset = dailyOffsetSeconds(agentId, time);
        if (now.getSeconds() < offset) continue;
        firedToday.add(marker);
        await runOnce(`daily ${time}`);
        return;
      }

      if (current.syncIntervalMinutes > 0) {
        const offset = intervalOffsetSeconds(agentId, current.syncIntervalMinutes) * 1000;
        const dueAt = lastIntervalRun + current.syncIntervalMinutes * 60_000 + offset;
        if (Date.now() >= dueAt) {
          lastIntervalRun = Date.now();
          await runOnce(`every ${current.syncIntervalMinutes} minutes`);
        }
      }

      // Publish the real moment, offset included, so the screen shows when the
      // sync will happen rather than when the schedule nominally fires.
      const next = nextScheduledRun({
        agentId,
        now,
        intervalMinutes: current.autoSyncEnabled ? current.syncIntervalMinutes : 0,
        dailyTimes: current.autoSyncEnabled ? current.dailyTimes : [],
        lastIntervalRunAt: lastIntervalRun,
      });
      writeStatus({ nextSyncAt: next ? next.toISOString() : null });
  }

  lastIntervalRun = Date.now();

  // The catch-up run starts only once the ticker above exists, and is not
  // awaited. Awaiting it here meant no heartbeat could be sent until it
  // finished - and the first run after enrolment reads the whole history, so
  // the web called a machine offline for twenty minutes while its data was
  // arriving. The `running` guard inside runOnce still keeps this from
  // overlapping with a scheduled run.
  if (settings.autoSyncEnabled && settings.syncIntervalMinutes > 0) {
    void runOnce("startup");
  }
}

function status(): void {
  const credential = loadCredential();
  const state = loadState();
  const queue = new OfflineQueue(dataDir());

  console.log(`agent version : ${AGENT_VERSION}`);
  console.log(`hostname      : ${machineHostname()}`);
  console.log(`enrolled      : ${credential ? `${credential.facilityCode} · ${credential.facilityName}` : "ยังไม่ได้ลงทะเบียน"}`);
  console.log(`pcucode       : ${credential?.expectedPcucode ?? "-"}`);
  console.log(`central       : ${credential?.centralApiUrl ?? "-"}`);
  console.log(`ข้อมูลถึงวันที่ : ${state.lastSyncedVisitDate ?? "-"}`);
  console.log(`ซิงก์ล่าสุด    : ${state.lastSyncAt ?? "-"}`);
  console.log(`คิวค้างส่ง     : ${queue.count("PENDING")} chunk (ล้มเหลว ${queue.count("FAILED")})`);
}

/** Prints or updates data/settings.json; used by the desktop app. */
function settings(): void {
  const patch: Record<string, unknown> = {};
  const interval = arg("interval");
  const times = arg("times");
  const auto = arg("auto");

  if (interval && interval !== "true") patch.syncIntervalMinutes = Number(interval);
  if (times && times !== "true") {
    patch.dailyTimes = times
      .split(",")
      .map((item) => item.trim())
      .filter((item) => /^\d{2}:\d{2}$/.test(item));
  }
  if (auto) patch.autoSyncEnabled = auto !== "false";

  const result = Object.keys(patch).length ? saveSettings(patch) : loadSettings();
  console.log(JSON.stringify(result, null, 2));
}

/**
 * Reads or replaces the JHCIS connection.
 *
 * `jhcis` on its own prints the settings in use, with the password masked, so
 * the desktop app can show them. `jhcis --set` reads the new settings as JSON
 * on stdin rather than from the command line, because arguments are visible to
 * every process on the machine and one of these fields is a password.
 */
async function jhcis(): Promise<void> {
  if (!process.argv.includes("--set")) {
    const current = jhcisConfig();
    const overridden = loadJhcisOverride() !== null;
    console.log(
      JSON.stringify(
        {
          host: current.host,
          port: current.port,
          database: current.database,
          user: current.user,
          hasPassword: Boolean(current.password),
          // false = ยังใช้ค่าจาก .env อยู่ (ยังไม่เคยตั้งจากหน้าจอ)
          fromOverride: overridden,
        },
        null,
        2,
      ),
    );
    return;
  }

  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) throw new Error("ไม่ได้รับค่าการเชื่อมต่อทาง stdin");

  const input = JSON.parse(raw) as Partial<Record<string, unknown>>;
  const host = String(input.host ?? "").trim();
  const user = String(input.user ?? "").trim();
  const port = Number(input.port ?? 3306);
  if (!host) throw new Error("ต้องระบุ host หรือ IP ของ JHCISDB");
  if (!user) throw new Error("ต้องระบุชื่อผู้ใช้ฐานข้อมูล");
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`port ไม่ถูกต้อง: ${String(input.port)}`);
  }

  // No password in the payload means "keep the one already stored", so moving
  // the server to a new IP does not require retyping it.
  const existing = loadJhcisOverride();
  const password =
    typeof input.password === "string"
      ? input.password
      : (existing?.password ?? process.env.JHCIS_DB_PASSWORD ?? "");

  saveJhcisOverride({
    host,
    port,
    database: String(input.database ?? "jhcisdb").trim() || "jhcisdb",
    user,
    password,
  });
  console.log(`บันทึกการเชื่อมต่อแล้ว: ${user}@${host}:${port}`);
}

/**
 * `agent time-sync` - what the elevated scheduled task runs.
 *
 * Setting the system clock needs rights the signed-in member of staff does not
 * have, so the installer registers a task that runs this, elevated, with a
 * fixed action and no arguments to steer. It measures, asks Windows to
 * resynchronise, measures again, and writes what it found where the window can
 * read it. It changes nothing else about the machine's time configuration.
 */
/**
 * Which account this process is running under.
 *
 * Used only to tell a scheduled task apart from a button on the window. Falls
 * back rather than throwing, because a diagnostic must never be the reason a
 * clock never gets fixed.
 */
function runningAccount(): string {
  try {
    return process.env.USERNAME || userInfo().username || "unknown";
  } catch {
    return "unknown";
  }
}

async function timeSync(): Promise<void> {
  const credential = loadCredential();
  const baseUrl = credential?.centralApiUrl ?? centralApiUrl();
  const { reading, attempts, detail } = await healClock(baseUrl);
  writeStatus({
    clockState: reading.state,
    clockSkewSeconds: reading.skewSeconds,
    lastClockCheckAt: reading.checkedAt,
    timeSyncTaskLastRunAt: new Date().toISOString(),
    timeSyncTaskLastResult:
      `${reading.state} skew=${reading.skewSeconds}s attempts=${attempts} as=${runningAccount()}` +
      (detail ? ` · ${detail}` : ""),
  });
  console.log(
    `เวลาเครื่องต่างจากศูนย์กลาง ${reading.skewSeconds} วินาที · สถานะ ${reading.state}` +
      (attempts ? ` · สั่งซิงก์ ${attempts} ครั้ง` : "") +
      (detail ? ` · ${detail}` : ""),
  );
  if (reading.state !== "HEALTHY") process.exitCode = 1;
}

/**
 * `agent update-slot [--out <file>]` - the one line the installer needs.
 *
 * Prints the `HH:MM` at which this machine's update check is anchored, so
 * the scheduled task lands in this clinic's own minute of the half hour.
 * Read-only apart from the file the installer names; nothing secret.
 *
 * Identity is the agentId when enrolled and the hostname when not. On an
 * upgrade the credential is already there, so a clinic keeps its slot.
 */
function updateSlot(): void {
  const identity = loadCredential()?.agentId ?? machineHostname();
  const value = updateCheckStartTime(identity);
  console.log(value);
  const out = arg("out");
  if (out) writeFileSync(out, `${value}
`, "utf8");
}

/**
 * `agent auto-update` - the SYSTEM task, and the only thing that installs.
 *
 * Runs every thirty minutes at this machine's slot, a few minutes after
 * boot, and whenever the worker asks Task Scheduler to run it because the
 * centre handed down a command. Whichever way it started, the work is the
 * same engine: a held command from the centre is honoured first; failing
 * that, the ordinary "is anything newer" check.
 *
 * Everything it acts on it fetches itself: the manifest from Central, the
 * hash from that manifest, the file from the fixed download route. It accepts
 * no path, no version and no URL from the caller, because the caller is an
 * unprivileged tray and this process is not. It also refuses to install while
 * a sync is mid-flight - the queue would survive, but there is no reason to
 * interrupt a run that is nearly done.
 *
 * As SYSTEM it can also see its own scheduled task, so it checks the task is
 * the one v1.1.10 wants and repairs it if not - a task written by an older
 * installer without catch-up or battery flags is exactly what left a machine
 * on v1.1.8 for a day.
 */
async function autoUpdate(): Promise<void> {
  const credential = loadCredential();
  const baseUrl = credential?.centralApiUrl ?? centralApiUrl();
  const appDir = resolve(process.execPath, "..", "..");

  // Recorded on every path below, so "the task never ran" and "the task ran
  // and found nothing" stop looking the same from outside.
  const taskRunAt = new Date().toISOString();
  const account = runningAccount();
  const record = (result: string) =>
    writeStatus({
      autoUpdateTaskLastRunAt: taskRunAt,
      autoUpdateTaskLastResult: `${result} as=${account}`,
    });

  // The task's own health, only where it can be seen (SYSTEM). Written for
  // the worker to report; repaired when it is not what this version wants.
  if (runningAsSystem()) {
    const health = await readUpdaterTaskHealth();
    const repair = await repairUpdaterTask({
      appDir,
      identity: credential?.agentId ?? machineHostname(),
      health,
    });
    saveUpdaterTaskHealth({ ...health, repaired: repair.repaired, error: repair.repaired ? null : (updaterTaskNeedsRepair(health) ? repair.reason : null) });
  }

  // A command inherited from before a restart is settled before anything
  // else: an install that completed is SUCCESS now, not "installing" for ever.
  reconcileUpdateCommandAfterRestart();
  const held = loadUpdateCommand();
  const command = held && held.commandId && !isTerminal(held.state) ? held : null;
  const trigger = command ? "command" : "scheduled";

  const result = await runUpdateEngine({
    baseUrl,
    agentId: credential?.agentId ?? null,
    trigger,
    command,
    force: has("force"),
  });
  const checkedAt = new Date().toISOString();
  const cmdTag = command ? ` command=${command.commandId}` : "";
  const readinessStatus = result.readiness ? {
    updateReadiness: result.readiness.readiness,
    updateProgramFiles: result.readiness.programFiles,
    updateMissingFiles: result.readiness.missingFiles,
    updateCorruptedFiles: result.readiness.corruptedFiles,
    updateRepairedFiles: result.readiness.repairedFiles,
    updateStatePreservation: result.readiness.statePreservation,
    updateEnvironment: result.readiness.environment,
    updateTargetPackage: result.readiness.targetPackage,
    updateReadinessBlockers: result.readiness.blockers,
  } : {};

  switch (result.state) {
    case "NONE":
      writeStatus({ updateState: "NONE", updateLatestVersion: result.version ?? AGENT_VERSION, updateCheckedAt: checkedAt, updateDetail: null });
      record(`NONE latest=${result.version ?? AGENT_VERSION} running=${AGENT_VERSION}${cmdTag}`);
      console.log(result.detail);
      return;
    case "AVAILABLE":
      writeStatus({ updateState: "AVAILABLE", updateLatestVersion: result.version ?? null, updateCheckedAt: checkedAt, updateDetail: result.detail });
      record(`AVAILABLE version=${result.version ?? "?"} authorization=required`);
      console.log(result.detail);
      return;
    case "BLOCKED":
      writeStatus({ updateState: "BLOCKED", updateLatestVersion: result.version ?? null, updateCheckedAt: checkedAt, updateDetail: result.detail, ...readinessStatus });
      record(`BLOCKED version=${result.version} ${result.detail}${cmdTag}`);
      log.warn("มีรุ่นใหม่แต่ติดตั้งอัตโนมัติไม่ได้", { version: result.version, reason: result.detail });
      console.log(`พบรุ่น ${result.version} แต่ ${result.detail}`);
      process.exitCode = 1;
      return;
    case "WAITING_FOR_IDLE":
      writeStatus({ updateState: "READY", updateLatestVersion: result.version ?? null, updateCheckedAt: checkedAt, updateDetail: result.detail, ...readinessStatus });
      record(`WAITING_FOR_SYNC version=${result.version}${cmdTag}`);
      console.log("กำลังซิงก์อยู่ จะติดตั้งรุ่นใหม่รอบถัดไป");
      return;
    case "INSTALLING":
      // The installer has been handed the program files and is waiting for
      // this process to let go of runtime\node.exe - so nothing more happens
      // here: write the status the screen shows until the new build starts
      // and writes its own, then return and exit. The tray is reopened by the
      // installer itself (`post-install`), because there is no updater left
      // to do it once the install is through.
      writeStatus({ updateState: "READY", updateLatestVersion: result.version ?? null, updateCheckedAt: checkedAt, updateDetail: "กำลังติดตั้ง รอเริ่มโปรแกรมใหม่", ...readinessStatus });
      record(`HANDED_OFF version=${result.version}${cmdTag}`);
      console.log(`ส่งต่อให้ตัวติดตั้งรุ่น ${result.version} แล้ว`);
      return;
    case "FAILED":
    default: {
      const message = result.detail;
      // A failed update must never make the thing it was updating unusable.
      // Nothing here touches the queue, the credential or the watermark.
      log.warn("อัปเดตไม่สำเร็จ จะใช้รุ่นเดิมต่อไป", { version: result.version, code: result.errorCode, error: message });
      writeStatus({ updateState: "FAILED", updateLatestVersion: result.version ?? null, updateCheckedAt: checkedAt, updateDetail: message.slice(0, 200), ...readinessStatus });
      record(`FAILED version=${result.version ?? "?"} ${result.errorCode ?? ""} ${message.slice(0, 120)}${cmdTag}`);
      process.exitCode = 1;
      return;
    }
  }
}

/**
 * `agent post-install` - what the installer runs, itself, at the end of an
 * unattended upgrade: bring the tray back for whoever is signed in.
 *
 * Until v1.1.10 the updater did this after waiting for the installer. It no
 * longer waits (see handOffInstaller), so the step moved to the one process
 * that is still there when the files are in place. Fixed action, no
 * arguments from outside, best effort: a failure is logged and the next logon
 * starts the program anyway.
 */
async function postInstall(): Promise<void> {
  const appDir = resolve(process.execPath, "..", "..");
  const ok = await relaunchTrayForConsoleUser(appDir);
  console.log(ok ? "เริ่ม Agent ในถาดระบบให้ผู้ใช้ที่ล็อกอินอยู่แล้ว" : "ไม่ได้เริ่ม Agent จะเริ่มเองเมื่อล็อกอินครั้งถัดไป");
}

/**
 * `agent update-task-xml --out <file>` - the task definition for the installer.
 *
 * The installer registers the scheduled task from this XML rather than from
 * schtasks switches, so every setting that left a v1.1.8 machine unable to
 * update - no catch-up of missed triggers, no start on battery, no boot
 * trigger - is stated explicitly and tested. Read-only apart from the file
 * the installer names.
 */
function updateTaskXmlCommand(): void {
  const identity = loadCredential()?.agentId ?? machineHostname();
  const appDir = arg("app-dir") ?? resolve(process.execPath, "..", "..");
  const xml = updateTaskXml(updateTaskDefinition({ appDir, identity }));
  const out = arg("out");
  if (out) writeFileSync(out, "\uFEFF" + xml, { encoding: "utf16le" });
  else console.log(xml);
}

async function main(): Promise<void> {
  const command = process.argv[2] ?? "help";
  switch (command) {
    case "doctor":
    case "test-jhcis":
      return doctor();
    case "enroll":
      return enroll();
    case "sync":
      return sync();
    case "retry":
      return retry();
    case "verify":
      return verify();
    case "run":
      return run();
    case "status":
      return status();
    case "settings":
      return settings();
    case "jhcis":
      return jhcis();
    case "time-sync":
      return timeSync();
    case "auto-update":
      return autoUpdate();
    case "update-slot":
      return updateSlot();
    case "post-install":
      return postInstall();
    case "update-task-xml":
      return updateTaskXmlCommand();
    default:
      console.log(
        [
          `sdc-agent ${AGENT_VERSION}`,
          "",
          "  doctor                          ตรวจการเชื่อมต่อและ schema ของ JHCISDB",
          "  enroll --token <TOKEN> [--url]  ลงทะเบียนกับ Central",
          "  sync [--mode INITIAL|INCREMENTAL|MANUAL_RANGE] [--from YYYY-MM-DD] [--to YYYY-MM-DD]",
          "  retry                           ส่งข้อมูลที่ค้างในคิวใหม่",
          "  verify [--from] [--to] [--check-only]",
          "                                  ตรวจความครบถ้วนรายเดือนกับศูนย์กลาง แล้วซ่อมส่วนที่ขาด",
          "  run                             ทำงานต่อเนื่อง (สำหรับ Windows Service)",
          "  status                          สรุปสถานะในเครื่อง",
          "  settings [--interval N] [--times 08:00,16:00] [--auto true|false]",
          "                                  ดู/ตั้งค่าตารางการซิงก์ในเครื่อง",
          "  jhcis [--set]                   ดูการเชื่อมต่อ JHCISDB (--set = อ่านค่าใหม่เป็น JSON ทาง stdin)",
          "  update-slot [--out <file>]      เวลาเริ่ม (HH:MM) ของงานตรวจรุ่นใหม่ประจำเครื่องนี้ (ตัวติดตั้งใช้)",
          "  update-task-xml [--out <file>]  นิยามงานตรวจรุ่นใหม่ (Task Scheduler XML) ประจำเครื่องนี้ (ตัวติดตั้งใช้)",
        ].join("\n"),
      );
  }
}

main().catch((error) => {
  log.error("command failed", { error: error instanceof Error ? error.message : String(error) });
  console.error(`\nผิดพลาด: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
