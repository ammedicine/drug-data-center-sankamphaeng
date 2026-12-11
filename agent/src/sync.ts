/**
 * Sync pipeline: Extract -> Validate -> Normalize -> Batch -> Upload -> Verify
 * -> Commit (PROJECT_SPEC section 10).
 *
 * Everything is written to the offline queue before it is uploaded, so a
 * network outage or a crash only delays delivery - it never loses data.
 */
import type { AgentConfigResponse, DrugUsageRecord, HistoricalBackfillContext } from "@shared/canonical";
import { classifyCentralFailure } from "@shared/agent-status";
import {
  applySyncStartFloor,
  checkManualRange,
  type ManualRangeRefusal,
} from "@shared/sync-control";

import {
  AGENT_BUILD_ID,
  AGENT_CAPABILITIES,
  AGENT_VERSION,
  JHCIS_PROBE_TIMEOUT_MS,
  dataDir,
  loadState,
  syncStartDate,
  loadStatus,
  machineHostname,
  type AgentStatus,
  requireCredential,
  saveState,
  writeStatus,
  type AgentCredentialFile,
} from "./config";
import { CentralApiError, CentralClient, withRetry } from "./central/client";
import { JhcisConnection, withDeadline } from "./jhcis/connection";
import { UsageExtractor } from "./jhcis/extractor";
import { SchemaInspector, type SchemaMapping } from "./jhcis/schema-inspector";
import {
  applyControlInstruction,
  markRunInFlight,
  beginPauseHandover,
  completePauseHandover,
  effectiveSyncState,
  pausedMessage,
  shouldStopForPause,
  syncPaused,
} from "./control";
import {
  acceptUpdateCommand,
  buildUpdateReport,
  reportFingerprint,
} from "./update-command";
import { requestUpdateTaskRun } from "./updater";
import { log } from "./logger";
import { OfflineQueue, type QueuedChunk } from "./queue/queue";
import {
  applyGlobalSyncStartDatePolicy,
  globalSyncStartDateHeartbeatReport,
} from "./global-sync-policy";
import { resolveNetworkIdentity } from "./network";
import {
  clearHistoricalBackfill,
  loadHistoricalBackfill,
  recordHistoricalBackfillCoverage,
} from "./historical-backfill";
import {
  NormalSyncRecoveryStore,
  coversRecovery,
  legacyRecoveryManifest,
  type NormalSyncRecoveryManifest,
} from "./recovery";

export type SyncMode = "INITIAL" | "INCREMENTAL" | "MANUAL_RANGE" | "RETRY";

const EXTRACT_PAGE_SIZE = 500;
/** Kept in step with the server's UPLOAD_CHUNK_SIZE. */
const DEFAULT_CHUNK_SIZE = 500;

/**
 * How much unsent work may pile up on disk before the reader waits.
 *
 * The reader is far faster than the link: measured against a mock Central at
 * 40ms per request, extraction finished 15 seconds into a 21 second run with
 * nothing uploaded, because the old code waited for ten whole chunks before
 * its first upload. Twelve chunks - about six thousand rows - is enough to
 * keep the uploader busy through a slow page without letting a full history
 * queue up unsent, and it bounds what a crash leaves behind.
 */
const MAX_PENDING_CHUNKS = 12;

/** Room to make before the reader resumes, so it does not stop and start. */
const RESUME_PENDING_CHUNKS = 6;

/** How often the uploader looks for work when the queue is empty. */
const UPLOAD_IDLE_MS = 40;

/** How long to wait after a failed upload before trying the queue again. */
const UPLOAD_BACKOFF_MS = 2000;

export interface SyncOptions {
  mode: SyncMode;
  explicitManual?: boolean;
  manualBatchRef?: string;
  from?: string | null;
  to?: string | null;
  /** extract and queue, but do not upload (used by `doctor --dry-run`) */
  dryRun?: boolean;
  /**
   * Count both sides afterwards and repair the difference (default true).
   * Set false for the repair runs themselves, so they cannot recurse.
   */
  reconcile?: boolean;
  /**
   * Compare monthly row counts with Central first and read only the months
   * that differ (default true). Set false when the range must be read
   * whatever the counts say - a repair run, or an operator asking for a
   * specific window because they believe what is stored there is wrong.
   */
  skipMatchingMonths?: boolean;
  /** Explicit Central authorization; ordinary MANUAL_RANGE never has this. */
  historicalBackfill?: HistoricalBackfillContext;
}

/** What the after-sync count found. */
export interface Reconciliation {
  /** rows JHCIS holds in the window */
  expected: number;
  /** rows the central database holds in the same window */
  central: number;
  /** rows the central server refused, with a reason recorded */
  rejected: number;
  /** rows still unaccounted for after the repair pass */
  gap: number;
  repairedRows: number;
  repairedMonths: string[];
}

/**
 * Thrown when an operator asks for a range that starts before the floor.
 *
 * Carries the two dates so the tray and the CLI can say both without
 * re-deriving either. Nothing patient-related is ever in here.
 */
export class ManualRangeRefusedError extends Error {
  readonly code: string;
  readonly requestedFromDate: string;
  readonly configuredSyncStartDate: string;

  constructor(refusal: ManualRangeRefusal) {
    super(refusal.message);
    this.name = "ManualRangeRefusedError";
    this.code = refusal.code;
    this.requestedFromDate = refusal.requestedFromDate;
    this.configuredSyncStartDate = refusal.configuredSyncStartDate;
  }
}

/**
 * A date that cannot be later than today.
 *
 * The watermark means "everything up to here has been checked", so a value in
 * the future is a claim about days that have not happened. Date-only
 * throughout, comparing the ISO strings the rest of the pipeline already uses
 * - no timezone conversion, because a usage date is a calendar day at a
 * สถานบริการ and not an instant.
 */
export function clampToToday(value: string): string {
  const now = today();
  return value > now ? now : value;
}

/**
 * Repairs a watermark that is already in the future.
 *
 * 05957 is carrying 2026-09-30 right now, written by a version that had no
 * ceiling, and it must recover without anybody editing a file by hand. Only
 * sync-derived state is touched: never JHCIS, never the credential, never the
 * enrolment or the identity of the agent or its สถานบริการ.
 */
export function normalizeFutureWatermark(): string | null {
  const state = loadState();
  const stored = state.lastSyncedVisitDate;
  if (!stored) return null;
  const capped = clampToToday(stored);
  if (capped === stored) return null;
  log.warn("FUTURE_WATERMARK_NORMALIZED", { stored, normalized: capped, today: today() });
  saveState({ ...state, lastSyncedVisitDate: capped });
  return capped;
}

/** Throws the refusal when an operator's range starts before the floor. */
function refuseManualRangeBeforeFloor(from: string, floor: string): void {
  const refusal = checkManualRange(from, floor);
  if (refusal) throw new ManualRangeRefusedError(refusal);
}

export interface SyncResult {
  batchRef: string;
  mode: SyncMode;
  rangeFrom: string;
  rangeTo: string;
  recordsRead: number;
  recordsSent: number;
  accepted: number;
  rejected: number;
  pendingChunks: number;
  /** null when the run was a dry run or a repair pass */
  reconciliation: Reconciliation | null;
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

function shiftDays(date: string, days: number): string {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

export function nextBatchRef(): string {
  const state = loadState();
  const sequence = state.batchSequence + 1;
  saveState({ ...state, batchSequence: sequence });
  const stamp = today().replace(/-/g, "");
  return `SYNC-${stamp}-${String(sequence).padStart(6, "0")}`;
}

/**
 * Resolves the date window.
 * Incremental re-reads the last `reprocessDays` days because JHCIS
 * visitdrug.dateupdate is not a reliable change marker on V5.1 - a row keyed
 * late would otherwise be missed. Re-reading is safe: the central server keys
 * every row deterministically and upserts.
 */
export async function resolveRange(
  mode: SyncMode,
  credential: AgentCredentialFile,
  /**
   * Loads the oldest and newest dispensing dates - only called when the answer
   * is actually needed. Both are MIN/MAX over a date expression that no index
   * covers, three seconds each on the development database, and an incremental
   * run with a watermark and a fixed end date needs neither. Paying for them on
   * every hourly run was three seconds of a รพ.สต.'s database server spent to
   * compute something that was then discarded.
   */
  loadBounds: () => Promise<{ min: string | null; max: string | null }>,
  explicit: { from?: string | null; to?: string | null },
  /**
   * Earliest dispensing date this สถานบริการ collects.
   *
   * Every mode leaves through this function, which is why the floor is applied
   * here rather than in each caller: the schedule, a reconciliation, a repair,
   * an operator's manual range and the empty-watermark case all become one
   * `from`, and that `from` is the SQL predicate the extractor reads with. A
   * floor applied after reading would still have made a รพ.สต. server walk
   * twenty years of dispensing to throw most of it away - which is the cost
   * the setting exists to remove, not merely the rows.
   */
  floor: string = syncStartDate(),
): Promise<{ from: string; to: string }> {
  // A watermark from the future is repaired before it is used to plan
  // anything, so a machine that already holds one recovers on its next run
  // rather than waiting for the calendar.
  normalizeFutureWatermark();
  const state = loadState();
  const watermark = state.lastSyncedVisitDate;
  const atOrAfterFloor = (from: string) => applySyncStartFloor(from, floor);

  // An incremental run that already knows where it left off, and is told where
  // to stop, can answer without touching JHCIS at all.
  if (mode !== "MANUAL_RANGE" && mode !== "INITIAL" && watermark && explicit.to) {
    return {
      from: atOrAfterFloor(shiftDays(watermark, -credential.reprocessDays)),
      to: explicit.to,
    };
  }
  if (mode === "MANUAL_RANGE" && explicit.from && explicit.to) {
    // Refused rather than raised. SyncRunner.run checks this before it opens
    // anything, and it is checked again here so the invariant holds for any
    // caller: a range an operator typed is either run as asked or not at all.
    refuseManualRangeBeforeFloor(explicit.from, floor);
    return { from: explicit.from, to: explicit.to };
  }

  const bounds = await loadBounds();
  const to = explicit.to ?? bounds.max ?? today();

  if (mode === "MANUAL_RANGE") {
    if (!explicit.from) throw new Error("MANUAL_RANGE requires --from");
    refuseManualRangeBeforeFloor(explicit.from, floor);
    return { from: explicit.from, to };
  }
  if (mode === "INITIAL") {
    return { from: atOrAfterFloor(explicit.from ?? bounds.min ?? shiftDays(to, -365)), to };
  }
  // No watermark is the case that matters most here. It is what an agent sees
  // after the centre's data for its สถานบริการ has been deliberately cleared,
  // and without a floor it walks back to whatever JHCIS holds - at 05957 that
  // was 2006, and 252,698 of the 268,474 rows it collected were older than the
  // สถานบริการ had any intention of keeping.
  if (!watermark) return { from: atOrAfterFloor(bounds.min ?? shiftDays(to, -365)), to };
  return { from: atOrAfterFloor(shiftDays(watermark, -credential.reprocessDays)), to };
}

/** p95 and friends, for the one log line that reports where a run's time went. */
function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length * p) / 100))];
}

/**
 * The last update report actually sent, so an unchanged one is not sent again.
 *
 * Process-local on purpose: the centre keeps the durable copy, and after a
 * restart the first heartbeat sends the report once regardless, which is also
 * how a SUCCESS written by the new build reaches the centre.
 */
let lastUpdateReportSent: string | null = null;

export class SyncRunner {
  /**
   * Counters for the run in progress. Reset at the start of each run so the
   * numbers describe that run and not the process's whole history.
   */
  private telemetry = {
    uploadRequests: 0,
    uploadMsTotal: 0,
    uploadDurations: [] as number[],
    retries: 0,
    peakQueueChunks: 0,
    firstUploadAt: null as number | null,
  };

  private readonly credential = requireCredential();
  private readonly client = new CentralClient(this.credential.centralApiUrl, this.credential);
  private readonly queue = new OfflineQueue(dataDir());
  private readonly recovery = new NormalSyncRecoveryStore(dataDir());

  /**
   * Status fields recording that the Central API just answered us. Only ever
   * called after a request came back, because that is the only thing proving
   * the link works: signed, accepted, replied to.
   */
  private centralAck(): Partial<AgentStatus> {
    const now = new Date().toISOString();
    return { centralState: "CONNECTED", centralConnected: true, centralAttemptAt: now, centralAckAt: now };
  }

  /**
   * Status fields recording that it did not. 401/403 is kept apart from
   * everything else because the two need different people: a network error
   * clears up on its own or is the clinic's internet, an auth error means this
   * machine's credential is no longer accepted. centralAckAt is left alone -
   * it still says when the link last genuinely worked.
   */
  /**
   * Why the centre would not talk to us.
   *
   * Every 401 used to become AUTH_ERROR, which the window rendered as "สิทธิ์
   * ถูกเพิกถอน" - the credential has been cancelled, contact the administrator.
   * A รพ.สต. whose clock had drifted 41 minutes was told exactly that, about a
   * machine that was working and needed its clock set. The signature check
   * refuses a request whose timestamp is outside the replay window, and that
   * refusal is a 401 like any other; only the error code separates them.
   */
  private centralFailure(error: unknown): Partial<AgentStatus> {
    const api = error instanceof CentralApiError ? error : null;
    const centralState = classifyCentralFailure({
      status: api?.status ?? 0,
      code: api?.code ?? null,
    });
    return {
      centralState,
      centralConnected: false,
      centralAttemptAt: new Date().toISOString(),
    };
  }

  /**
   * Sends chunks as they appear, one request at a time.
   *
   * Concurrency is deliberately one per Agent. Several รพ.สต. syncing at once
   * already give Central plenty of parallelism; adding more from inside a
   * single agent would multiply the load on one clinic's link and on TiDB
   * without evidence that either has spare capacity.
   *
   * A link that is down does not stop the reader: the queue is durable, so the
   * run keeps filling it and the rows go out when the connection returns. It
   * does stop the uploader from hammering a dead endpoint.
   */
  private async consumeQueue(
    pipeline: { producerDone: boolean; uploaderStalled: boolean },
    delivered: { accepted: number; rejected: number },
    onlyBatchRef?: string,
    allowPausedHistorical = false,
  ): Promise<void> {
    const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

    const pending = () => this.queue.count("PENDING", onlyBatchRef);
    while (!pipeline.producerDone || pending() > 0) {
      const depth = pending();
      this.telemetry.peakQueueChunks = Math.max(this.telemetry.peakQueueChunks, depth);
      if (depth === 0) {
        await sleep(UPLOAD_IDLE_MS);
        continue;
      }

      const flushed = await this.flushQueue(onlyBatchRef, allowPausedHistorical);
      delivered.accepted += flushed.accepted;
      delivered.rejected += flushed.rejected;

      // Whether anything got through, not whether the queue shrank: the reader
      // is adding chunks the whole time, so comparing the depth before and
      // after made a healthy link look stalled and switched backpressure off
      // exactly when it was needed.
      const movedNothing = flushed.accepted + flushed.rejected === 0;
      if (movedNothing && flushed.remaining > 0) {
        // Nothing got through. Stop waiting on it: the reader is released so
        // the range is still collected, and it will be delivered later.
        pipeline.uploaderStalled = true;
        if (pipeline.producerDone) return;
        await sleep(UPLOAD_BACKOFF_MS);
      } else {
        pipeline.uploaderStalled = false;
      }
    }
  }

  /**
   * Holds the reader back while the queue is full.
   *
   * Returns immediately when the uploader has stalled, because blocking then
   * would mean abandoning the extraction as well - and the whole point of a
   * durable queue is that reading can finish while the link is down.
   */
  private async awaitQueueSpace(pipeline: {
    producerDone: boolean;
    uploaderStalled: boolean;
  }, onlyBatchRef?: string): Promise<void> {
    const depth = () => this.queue.count("PENDING", onlyBatchRef);
    if (depth() < MAX_PENDING_CHUNKS) return;

    const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
    while (depth() > RESUME_PENDING_CHUNKS) {
      if (pipeline.uploaderStalled) return;
      await sleep(UPLOAD_IDLE_MS);
    }
  }

  /** Uploads everything still sitting in the queue (called on every run). */
  async flushQueue(
    onlyBatchRef?: string,
    allowPausedHistorical = false,
  ): Promise<{ accepted: number; rejected: number; remaining: number }> {
    let accepted = 0;
    let rejected = 0;
    const held = this.recovery.heldBatchRefs();

    for (const chunk of this.queue.list("PENDING")) {
      if (held.has(chunk.batchRef) || (onlyBatchRef && chunk.batchRef !== onlyBatchRef)) continue;
      // Between chunks, never inside one. A pause that arrives mid-upload lets
      // the current atomic unit finish and stops before the next: the queue
      // stays coherent, nothing is half-delivered, and what is left on disk is
      // exactly what has not been sent yet.
      if (!allowPausedHistorical && shouldStopForPause()) {
        beginPauseHandover();
        log.info("หยุดส่งข้อมูลตามคำสั่งผู้ดูแลระบบ ชุดที่ยังไม่ส่งยังอยู่ในคิว", {
          pending: this.queue.count("PENDING"),
        });
        break;
      }
      // Rows from before this สถานบริการ's collection floor never go up.
      //
      // A chunk written before the floor moved can still be sitting here, and
      // sending it would put back exactly what the floor exists to keep out.
      // The rows are set aside rather than deleted: local sync-derived work,
      // still readable if the floor is ever lowered, and JHCIS untouched.
      const floor = syncStartDate();
      const parked = this.queue.quarantineBelowFloor(chunk, floor);
      if (parked.setAside) {
        log.warn("พักข้อมูลที่เก่ากว่าวันที่เริ่มเก็บข้อมูลไว้ ไม่ส่งขึ้นศูนย์กลาง", {
          batchRef: chunk.batchRef,
          sequence: chunk.sequence,
          floor,
          setAside: parked.setAside,
          kept: parked.kept,
        });
        if (!parked.kept) continue;
        chunk.records = chunk.records.filter((r) => r.usageDate >= floor);
      }

      const uploadStartedAt = Date.now();
      const prepared = this.queue.prepareForUpload(chunk);
      try {
        const result = await withRetry(
          () =>
            this.client.upload({
              batchRef: prepared.batchRef,
              chunkRef: prepared.chunkRef,
              payloadSha256: prepared.payloadSha256,
              pcucode: prepared.pcucode,
              sourceVersion: prepared.sourceVersion,
              records: prepared.records,
            }),
          {
            label: `upload ${chunk.batchRef}#${chunk.sequence}`,
            onRetry: () => (this.telemetry.retries += 1),
            stopOnSyncPaused: !allowPausedHistorical,
          },
        );
        accepted += result.accepted;
        rejected += result.rejected;
        this.telemetry.uploadRequests += 1;
        this.telemetry.uploadMsTotal += Date.now() - uploadStartedAt;
        this.telemetry.uploadDurations.push(Date.now() - uploadStartedAt);
        this.telemetry.firstUploadAt ??= Date.now();
        const before = loadStatus();
        writeStatus({
          phase: "uploading",
          syncPhase: "UPLOADING",
          // uploaded is what left this machine; accepted and rejected are what
          // Central said it did with them. Conflating the two is how a screen
          // claims rows arrived that were actually refused.
          uploaded: before.uploaded + chunk.records.length,
          recordsUploaded: before.recordsUploaded + chunk.records.length,
          recordsAccepted: before.recordsAccepted + result.accepted,
          recordsRejected: before.recordsRejected + result.rejected,
          pendingChunks: this.queue.count("PENDING"),
          lastProgressAt: new Date().toISOString(),
          ...this.centralAck(),
        });
        if (result.rejects.length) {
          log.warn("central rejected records", {
            batchRef: chunk.batchRef,
            sample: result.rejects.slice(0, 3),
          });
        }
        this.queue.ack(chunk, result.rejected);
      } catch (error) {
        const permanent = error instanceof CentralApiError && error.permanent;
        const message = error instanceof CentralApiError && error.code === "BATCH_INVALIDATED"
          ? `BATCH_INVALIDATED: ${error.message}`
          : error instanceof Error ? error.message : String(error);
        this.queue.fail(prepared, message, permanent);
        log.error("chunk upload failed", {
          batchRef: chunk.batchRef,
          sequence: chunk.sequence,
          permanent,
          error: message,
        });
        // A failed upload is never evidence of a working link. This used to be
        // `centralConnected: !permanent`, which called every retryable failure
        // - a timeout, a reset connection, DNS failing - a successful
        // connection, so the tray said "เชื่อมต่อแล้ว" precisely when nothing
        // was getting through.
        writeStatus({
          phase: "error",
          syncPhase: "ERROR",
          lastError: message,
          pendingChunks: this.queue.count("PENDING"),
          ...this.centralFailure(error),
        });
        if (!permanent) break; // network is down - stop and retry on the next run
      }
    }

    const remaining = onlyBatchRef ? this.queue.count("PENDING", onlyBatchRef) :
      this.queue.list("PENDING").filter((chunk) => !held.has(chunk.batchRef)).length;
    return { accepted, rejected, remaining };
  }

  /**
   * Delivers chunks that can no longer be uploaded under their original batch
   * (the server closed it, or it never existed) by re-filing them under a new
   * RETRY batch. Without this, a run interrupted at the wrong moment leaves
   * rows parked in failed/ that no amount of retrying can move.
   */
  async recoverOrphanChunks(): Promise<{ recovered: number; batchRef: string | null }> {
    const held = this.recovery.heldBatchRefs();
    const failed = this.queue.list("FAILED").filter((chunk) => !held.has(chunk.batchRef));
    if (!failed.length) return { recovered: 0, batchRef: null };
    if (!(await this.client.config()).safeSyncRecovery) {
      throw new Error("Central does not support safe orphan recovery checks");
    }
    const stuck: QueuedChunk[] = [];
    for (const chunk of failed) {
      if (chunk.lastError?.startsWith("BATCH_INVALIDATED:")) continue;
      try {
        const result = await this.client.startSync({
          batchRef: chunk.batchRef, mode: "RETRY", pcucode: chunk.pcucode,
          rangeFrom: null, rangeTo: null, recordsRead: 0, checkOnly: true,
        });
        if (result.checkedOnly !== true) throw new Error("Central does not support safe orphan recovery checks");
      } catch (error) {
        if (error instanceof CentralApiError && error.code === "BATCH_INVALIDATED") continue;
        if (!(error instanceof CentralApiError && error.code === "BATCH_NOT_FOUND")) throw error;
      }
      stuck.push(chunk);
    }
    if (!stuck.length) return { recovered: 0, batchRef: null };

    const pcucode = stuck[0].pcucode;
    const dates = stuck
      .flatMap((chunk) => chunk.records.map((record) => record.usageDate))
      .filter(Boolean)
      .sort();
    const records = stuck.reduce((sum, chunk) => sum + chunk.records.length, 0);
    const batchRef = nextBatchRef();

    await withRetry(
      () =>
        this.client.startSync({
          batchRef,
          mode: "RETRY",
          rangeFrom: dates[0] ?? null,
          rangeTo: dates[dates.length - 1] ?? null,
          pcucode,
          recordsRead: records,
          orphanSourceBatchRefs: [...new Set(stuck.map((chunk) => chunk.batchRef))],
        }),
      { label: "recovery batch" },
    );

    let sequence = 0;
    for (const chunk of stuck) this.queue.rehome(chunk, batchRef, ++sequence);

    const flushed = await this.flushQueue(batchRef);
    await withRetry(
      () =>
        this.client.completeSync({
          batchRef,
          status: flushed.remaining === 0 ? "COMPLETED" : "FAILED",
          recordsRead: records,
          recordsSent: records,
          lastVisitDate: null,
          errorMessage: flushed.remaining ? `ยังค้าง ${flushed.remaining} ชุด` : null,
        }),
      { label: "recovery complete" },
    );

    log.info("recovered orphaned chunks", { batchRef, chunks: stuck.length, records });
    return { recovered: records, batchRef };
  }

  async run(options: SyncOptions): Promise<SyncResult> {
    // An operator's own range is checked before anything else happens, and
    // before a JHCIS connection exists.
    //
    // Refused, not narrowed. Turning "read from 2019" into "read from 2022"
    // would report a successful backfill over three years it never touched -
    // and the operator would have no way to know. Refusing here means no
    // connection is opened, no batch is created, no watermark moves and
    // nothing is enqueued: the request simply did not happen.
    if (options.mode === "MANUAL_RANGE" && options.from && !options.historicalBackfill) {
      const refusal = checkManualRange(options.from, syncStartDate());
      if (refusal) {
        log.warn("ปฏิเสธช่วงวันที่ที่ขอ เพราะเริ่มก่อนวันที่เริ่มเก็บข้อมูลของ Agent", {
          code: refusal.code,
          requestedFromDate: refusal.requestedFromDate,
          configuredSyncStartDate: refusal.configuredSyncStartDate,
        });
        writeStatus({
          phase: "error",
          syncPhase: "ERROR",
          lastError: refusal.message,
        });
        throw new ManualRangeRefusedError(refusal);
      }
    }

    // Nothing is read from JHCIS while the centre has this สถานบริการ paused.
    // Checked before the connection is even opened: a paused agent should not
    // be putting load on a clinic's database server to produce rows that will
    // be refused.
    if (syncPaused() && !options.historicalBackfill) {
      log.info("ข้ามการซิงก์เพราะถูกหยุดโดยผู้ดูแลระบบส่วนกลาง");
      completePauseHandover();
      writeStatus({
        phase: "idle",
        syncPhase: "IDLE",
        message: pausedMessage(),
        lastError: null,
      });
      return {
        batchRef: "",
        mode: options.mode,
        rangeFrom: "",
        rangeTo: "",
        recordsRead: 0,
        recordsSent: 0,
        accepted: 0,
        rejected: 0,
        pendingChunks: this.queue.count("PENDING"),
        reconciliation: null,
      };
    }
    // From here a run is genuinely in flight, so a pause arriving now is a
    // handover rather than an immediate stop.
    markRunInFlight(true);
    const runStartedAt = Date.now();
    let extractStartedAt = runStartedAt;
    let extractEndedAt = runStartedAt;
    this.telemetry = {
      uploadRequests: 0,
      uploadMsTotal: 0,
      uploadDurations: [],
      retries: 0,
      peakQueueChunks: 0,
      firstUploadAt: null,
    };
    const db = new JhcisConnection();
    try {
      const inspector = new SchemaInspector(db);
      const { report, mapping } = await inspector.inspect();

      if (!mapping) {
        throw new Error(
          `JHCIS schema ไม่รองรับการดึงข้อมูลการจ่ายยา: ${report.warnings.join("; ")}`,
        );
      }
      const pcucode = report.pcucode;
      if (!pcucode) throw new Error("ไม่สามารถอ่าน pcucode จาก JHCISDB ได้ (office.offid)");
      if (pcucode !== this.credential.expectedPcucode) {
        throw new Error(
          `pcucode ของ JHCISDB (${pcucode}) ไม่ตรงกับสถานบริการที่ลงทะเบียนไว้ (${this.credential.expectedPcucode})`,
        );
      }

      const extractor = new UsageExtractor(db, mapping);
      const manual = Boolean(options.explicitManual && !options.historicalBackfill && !options.dryRun);
      let recovery = options.historicalBackfill ? null : this.recovery.load();
      let deferred = options.historicalBackfill ? [] : this.recovery.deferred();
      const held = new Set(deferred.map((candidate) => candidate.batchRef));
      const eligiblePending = !recovery && !options.historicalBackfill
        ? this.queue.list("PENDING").filter((chunk) => !held.has(chunk.batchRef)) : [];
      if (eligiblePending.length) {
        try {
          recovery = legacyRecoveryManifest(
            loadStatus(), eligiblePending,
            this.queue.list("FAILED").filter((chunk) => !held.has(chunk.batchRef)).length,
          );
        } catch (error) {
          // A manual request may proceed in its own batch with ambiguous legacy
          // files left untouched. Automatic recovery still requires exact evidence.
          if (!manual) throw error;
        }
        if (recovery) this.recovery.save(recovery);
      }
      const sameManual = (candidate: NormalSyncRecoveryManifest) => Boolean(candidate.pcucode === pcucode &&
        candidate.explicitManual && !candidate.invalidated &&
        (options.manualBatchRef ? candidate.batchRef === options.manualBatchRef :
          !candidate.batchRef.startsWith("WEB-") &&
          (options.from && options.to
            ? candidate.rangeFrom === options.from && candidate.rangeTo === options.to
            : candidate.mode === options.mode)));
      let displaced: NormalSyncRecoveryManifest | undefined;
      if (manual && recovery && !sameManual(recovery)) {
        this.recovery.defer(recovery);
        displaced = recovery;
        deferred = [recovery, ...deferred];
        recovery = null;
      }
      const resumingExistingBatch = Boolean(recovery);
      // Memoised so a mode that does need the bounds still pays for them once.
      let bounds: { min: string | null; max: string | null } | null = null;
      const loadBounds = async (): Promise<{ min: string | null; max: string | null }> => {
        if (!bounds) {
          const [min, max] = await Promise.all([
            extractor.minUsageDate(pcucode),
            extractor.maxUsageDate(pcucode),
          ]);
          bounds = { min, max };
        }
        return bounds;
      };
      const requested = recovery
        ? { from: recovery.rangeFrom, to: recovery.rangeTo }
        : await resolveRange(options.mode, this.credential, loadBounds, options);
      const sourceVersion = report.jhcisVersion ?? report.mysqlVersion;

      // Read only what the centre is missing.
      //
      // An incremental run re-reads reprocessDays behind the watermark every
      // time, to catch visits keyed in late. On an hourly schedule that is the
      // same week of rows extracted from JHCIS and pushed over the wire again
      // and again, almost always to be discarded centrally as duplicates -
      // load on the รพ.สต. server for nothing.
      //
      // Comparing row counts per month first is two cheap queries, and when
      // they agree there is nothing to do at all. Only the months that differ
      // are read, and the range is narrowed to span just those.
      // Only an INCREMENTAL run may skip: it is the one that repeats on a
      // schedule and re-reads the same days. A range someone asked for
      // explicitly - MANUAL_RANGE, a repair, a first full read - is read as
      // asked, because the reason for asking is usually that what is stored
      // for those days is not trusted, and counts alone would not show that.
      const maySkip = !manual && !recovery && (options.skipMatchingMonths ?? options.mode === "INCREMENTAL");
      const range = maySkip
        ? await this.narrowToMissing(extractor, pcucode, requested)
        : requested;

      if (!range) {
        log.info("ไม่มีอะไรต้องดึง ข้อมูลที่ศูนย์กลางตรงกับ JHCIS แล้ว", {
          from: requested.from,
          to: requested.to,
        });
        writeStatus({
          phase: "done",
          message: `ข้อมูลตรงกันแล้ว (${requested.from} ถึง ${requested.to}) ไม่ต้องดึงซ้ำ`,
          total: 0,
          extracted: 0,
          uploaded: 0,
          pendingChunks: this.queue.count("PENDING"),
          jhcisConnected: true,
          lastError: null,
          syncPhase: "SUCCESS",
          jhcisState: "CONNECTED",
          jhcisCheckedAt: new Date().toISOString(),
          rangeFrom: requested.from,
          rangeTo: requested.to,
          recordsExpected: 0,
          recordsExtracted: 0,
          recordsQueued: 0,
          recordsUploaded: 0,
          recordsAccepted: 0,
          recordsRejected: 0,
          lastProgressAt: new Date().toISOString(),
        });
        const flushed = await this.flushQueue();

        // Checking every month and finding nothing missing is progress, and it
        // has to be recorded as such. It was not: the run returned here without
        // opening a batch, so nothing ever advanced the watermark, and an agent
        // whose สถานบริการ was already complete - a re-enrolled one, for
        // instance - would verify the same span again on every schedule and
        // never move forward.
        //
        // A batch of nothing, closed as completed, says exactly that: this
        // range was verified, no rows needed moving. It goes through the same
        // authenticated start/complete pair as any other batch, so the centre
        // decides what to record and the agent cannot assert progress it has
        // not demonstrated.
        if (!options.dryRun && flushed.remaining === 0) {
          await this.recordVerifiedRange(pcucode, requested, options.mode);
        }

        return {
          batchRef: "",
          mode: options.mode,
          rangeFrom: requested.from,
          rangeTo: requested.to,
          recordsRead: 0,
          recordsSent: 0,
          accepted: flushed.accepted,
          rejected: flushed.rejected,
          pendingChunks: flushed.remaining,
          reconciliation: null,
        };
      }

      const recordsRead = recovery?.recordsRead ?? await extractor.countUsage(pcucode, range.from, range.to);
      const batchRef = recovery?.batchRef ?? options.historicalBackfill?.batchRef ?? options.manualBatchRef ?? nextBatchRef();
      const scopedBatch = manual || recovery || deferred.length > 0 || options.historicalBackfill
        ? batchRef : undefined;
      const recoveryEvidence = loadStatus();

      writeStatus({
        phase: "starting",
        message: `เตรียมซิงก์ ${range.from} ถึง ${range.to}`,
        total: recordsRead,
        extracted: 0,
        uploaded: 0,
        batchRef,
        jhcisConnected: true,
        lastError: null,
        // Published before a single row is read, so a screen can say which
        // days are being worked on instead of showing a bar with no subject,
        // and every counter starts from zero for this run rather than
        // carrying the previous one's totals.
        syncPhase: "READING",
        jhcisState: "CONNECTED",
        jhcisCheckedAt: new Date().toISOString(),
        rangeFrom: range.from,
        rangeTo: range.to,
        recordsExpected: recordsRead,
        recordsExtracted: 0,
        recordsQueued: 0,
        recordsUploaded: 0,
        recordsAccepted: recoveryEvidence.batchRef === batchRef ? recoveryEvidence.recordsAccepted : 0,
        recordsRejected: recoveryEvidence.batchRef === batchRef ? recoveryEvidence.recordsRejected : 0,
        syncStartedAt: new Date().toISOString(),
        lastProgressAt: new Date().toISOString(),
      });

      log.info("sync starting", {
        batchRef,
        mode: options.mode,
        from: range.from,
        to: range.to,
        recordsRead,
      });

      if (!options.dryRun) {
        if (!options.historicalBackfill && !recovery) {
          recovery = {
            schemaVersion: 1,
            intent: "NORMAL",
            batchRef,
            mode: options.mode,
            rangeFrom: range.from,
            rangeTo: range.to,
            pcucode,
            sourceVersion,
            recordsRead,
            recordsSent: 0,
            verifiedThrough: clampToToday(range === requested ? range.to : requested.to),
            phase: "UPLOADING",
            createdAt: new Date().toISOString(),
            ...(manual ? {
              explicitManual: true,
              supersedesBatchRef: (displaced?.pcucode === pcucode ? displaced :
                deferred.find((candidate) => candidate.pcucode === pcucode && coversRecovery(range, candidate)) ??
                deferred.find((candidate) => candidate.pcucode === pcucode))?.batchRef,
            } : {}),
          } satisfies NormalSyncRecoveryManifest;
          // Persist the batch identity before the first Central request. If
          // sync/start commits but its response is lost, restart must retry
          // this exact batchRef rather than inventing a second batch.
          this.recovery.save(recovery);
        }
        const started = await withRetry(
          () =>
            this.client.startSync({
              batchRef,
              mode: recovery?.mode ?? options.mode,
              rangeFrom: range.from,
              rangeTo: range.to,
              pcucode,
              recordsRead,
              supersedesBatchRef: recovery?.supersedesBatchRef,
              ...(manual || recovery?.explicitManual ? { resumeExisting: resumingExistingBatch } : {}),
              ...(options.historicalBackfill ? { historicalBackfill: options.historicalBackfill } : {}),
            }),
          { label: "sync start", stopOnSyncPaused: !options.historicalBackfill },
        ).catch((error: unknown) => {
          if (recovery && error instanceof CentralApiError &&
              (error.code === "BATCH_INVALIDATED" || error.code === "MANUAL_REQUEST_CHANGED")) {
            this.recovery.save({ ...recovery, invalidated: true });
          }
          throw error;
        });
        if (manual && !resumingExistingBatch && started.alreadyCompleted) {
          this.recovery.clear();
          return { batchRef, mode: options.mode, rangeFrom: range.from, rangeTo: range.to,
            recordsRead, recordsSent: 0, accepted: 0, rejected: 0, pendingChunks: 0, reconciliation: null };
        }
        if (recovery?.supersedesBatchRef && started.supersededBatchRef !== recovery.supersedesBatchRef) {
          throw new Error("Central did not confirm supersession; preserved previous recovery");
        }
      }

      // 1. Extract + queue. Nothing is uploaded before it is durable on disk.
      let sequence = 0;
      let recordsSent = recovery?.recordsSent ?? 0;
      let buffer: DrugUsageRecord[] = [];

      const flushBuffer = () => {
        if (!buffer.length) return;
        this.queue.enqueue({
          batchRef,
          sequence: ++sequence,
          pcucode,
          sourceVersion,
          records: buffer,
        });
        recordsSent += buffer.length;
        buffer = [];
        writeStatus({
          phase: "extracting",
          syncPhase: "READING",
          extracted: recordsSent,
          total: recordsRead,
          recordsExtracted: recordsSent,
          // Queued, not merely read: the chunk is durable on disk by now.
          recordsQueued: recordsSent,
          lastProgressAt: new Date().toISOString(),
        });
      };

      // Reader and uploader run together. The reader writes every chunk to the
      // durable queue first - nothing is uploaded that is not already on disk -
      // and the uploader sends whatever is there, so delivery starts within a
      // chunk of the first page rather than after the whole history has been
      // read. When the queue reaches MAX_PENDING_CHUNKS the reader waits: a
      // slow link must not turn into a quarter of a million rows held in a
      // process that could be killed at any moment.
      const pendingRecoveryRows = this.queue
        .list("PENDING")
        .filter((chunk) => chunk.batchRef === batchRef)
        .reduce((sum, chunk) => sum + chunk.records.length, 0);
      const durableRows = resumingExistingBatch ? this.queue.durableCoverage(batchRef).rows : 0;
      const extractionAlreadyDurable = Boolean(
        resumingExistingBatch &&
          recovery &&
          (recovery.phase === "COMPLETING" ||
            durableRows === recovery.recordsRead ||
            (recoveryEvidence.batchRef === batchRef ? recoveryEvidence.recordsAccepted + recoveryEvidence.recordsRejected : 0) + pendingRecoveryRows ===
              recovery.recordsRead),
      );
      extractStartedAt = Date.now();
      const pipeline = { producerDone: false, uploaderStalled: false };
      const delivered = { accepted: 0, rejected: 0 };
      const uploader = options.dryRun
        ? Promise.resolve()
        : this.consumeQueue(pipeline, delivered, scopedBatch, Boolean(options.historicalBackfill));

      try {
        if (extractionAlreadyDurable && recovery?.phase !== "COMPLETING") {
          // The process may have exited after writing its last chunk, before
          // it persisted the extracted count in the manifest.
          recordsSent = recordsRead;
        }
        if (!extractionAlreadyDurable) {
          recordsSent = 0;
          for await (const page of extractor.streamUsage(pcucode, range.from, range.to, EXTRACT_PAGE_SIZE)) {
            // Stop at a page boundary before producing any more chunks.
            if (!options.historicalBackfill && shouldStopForPause()) {
              beginPauseHandover();
              log.info("หยุดอ่านข้อมูลจาก JHCIS ตามคำสั่งผู้ดูแลระบบส่วนกลาง");
              break;
            }
            for (const record of page) {
              buffer.push(record);
              if (buffer.length >= DEFAULT_CHUNK_SIZE) {
                flushBuffer();
                if (!options.dryRun) await this.awaitQueueSpace(pipeline, scopedBatch);
              }
            }
          }
          flushBuffer();
        }
      } finally {
        extractEndedAt = Date.now();
        pipeline.producerDone = true;
        await uploader;
      }
      if (recovery && !options.historicalBackfill) {
        recovery = { ...recovery, recordsSent, phase: "UPLOADING" };
        this.recovery.save(recovery);
      }

      if (options.dryRun) {
        log.info("dry run - chunks queued but not uploaded", { batchRef, chunks: sequence });
        return {
          batchRef,
          mode: options.mode,
          rangeFrom: range.from,
          rangeTo: range.to,
          recordsRead,
          recordsSent,
          accepted: 0,
          rejected: 0,
          pendingChunks: this.queue.count("PENDING"),
          reconciliation: null,
        };
      }

      // 2. Drug master, the whole of cdrug in pages. A failure here must NOT
      // abort the run: the usage rows are already durable in the queue, and the
      // master is re-sent every sync.
      let masterSent = 0;
      try {
        if (options.historicalBackfill) throw new Error("HISTORICAL_MASTER_SKIPPED");
        for await (const page of extractor.streamDrugMaster()) {
          await withRetry(
            () =>
              this.client.upload({
                batchRef,
                pcucode,
                sourceVersion,
                drugs: page,
                records: [],
              }),
            { label: "upload drug master", stopOnSyncPaused: !options.historicalBackfill },
          );
          masterSent += page.length;
        }
        log.info("drug master uploaded", { batchRef, drugs: masterSent });
      } catch (error) {
        if (error instanceof Error && error.message === "HISTORICAL_MASTER_SKIPPED") {
          log.info("historical backfill leaves the drug master unchanged", { batchRef });
        } else log.warn("drug master upload failed - continuing with usage records", {
          batchRef,
          sent: masterSent,
          error: error instanceof Error ? error.message : String(error),
        });
      }

      // 3. Anything still queued: chunks the uploader could not deliver while
      //    the link was down, and leftovers from earlier runs. The totals are
      //    what the uploader already delivered plus whatever this last pass
      //    manages, so accepted and rejected count every row once.
      const drained = await this.flushQueue(
        scopedBatch,
        Boolean(options.historicalBackfill),
      );
      const flushed = {
        accepted: delivered.accepted + drained.accepted,
        rejected: delivered.rejected + drained.rejected,
        remaining: drained.remaining,
      };

      // A retryable interruption keeps the original batch open. Closing it as
      // FAILED would make its durable chunks impossible to resume under the
      // same receipt identities.
      if (recovery && flushed.remaining > 0) {
        writeStatus({
          phase: "error",
          syncPhase: "ERROR",
          pendingChunks: flushed.remaining,
          lastError: syncPaused() ? pausedMessage() : "อัปโหลดยังไม่ครบ",
        });
        return {
          batchRef,
          mode: recovery.mode,
          rangeFrom: range.from,
          rangeTo: range.to,
          recordsRead,
          recordsSent: recovery.recordsSent,
          accepted: flushed.accepted,
          rejected: flushed.rejected,
          pendingChunks: flushed.remaining,
          reconciliation: null,
        };
      }

      // 4. Count both sides before calling the run a success.
      //
      // Every step so far can report success and still leave a hole: a dropped
      // connection between chunks, a chunk the server refused for a reason the
      // agent treated as permanent, a PC restarted mid-run. Comparing the row
      // count JHCIS has for this window with what the central database ended up
      // holding is the only check that actually proves nothing was lost.
      let reconciliation: Reconciliation | null = null;
      if (options.reconcile !== false && !options.dryRun && flushed.remaining === 0) {
        reconciliation = await this.reconcile({
          extractor,
          pcucode,
          from: range.from,
          to: range.to,
          expected: recordsRead,
          rejected: Math.max(
            flushed.rejected + (recoveryEvidence.batchRef === batchRef ? recoveryEvidence.recordsRejected : 0),
            this.queue.durableCoverage(batchRef).rejected,
          ),
          repair: !options.historicalBackfill && !resumingExistingBatch && !recovery?.explicitManual,
        });
      }

      const complete =
        flushed.remaining === 0 && (reconciliation === null || reconciliation.gap === 0);

      if (recovery && !complete) {
        writeStatus({
          phase: "error",
          syncPhase: "ERROR",
          pendingChunks: flushed.remaining,
          lastError: `Recovery reconciliation gap ${reconciliation?.gap ?? 0}`,
        });
        return {
          batchRef,
          mode: recovery.mode,
          rangeFrom: range.from,
          rangeTo: range.to,
          recordsRead,
          recordsSent: recovery.recordsSent,
          accepted: flushed.accepted,
          rejected: flushed.rejected,
          pendingChunks: flushed.remaining,
          reconciliation,
        };
      }

      // How far this run has actually verified.
      //
      // `range` is only the part that needed reading. When months were skipped
      // they were skipped because they were compared and found complete, so
      // the run has verified everything up to the end of what was asked for,
      // not merely up to the end of the last month it happened to upload.
      // Reporting `range.to` pinned the watermark to that month and the next
      // run started from there again.
      //
      // Only when the run succeeded: a failed or partial run has verified
      // nothing, and `complete` already carries the queue and the post-sync
      // count comparison.
      // Never past today, whatever the range asked for.
      //
      // `agent verify` repairs a month at a time, so repairing the current
      // month asks for 2026-09-01..2026-09-30 and a completed run would report
      // the 30th as verified while standing on the 10th. Production 05957 did
      // exactly that. The next incremental run then computed its start from
      // the watermark and its end from the newest row that exists, producing
      // from 2026-09-23 to 2026-09-10 - a range that selects nothing - so the
      // สถานบริการ would have collected nothing at all until October.
      //
      // Today is the honest ceiling: a day that has not happened cannot have
      // been verified. Deliberately not MAX(usageDate), because a day with no
      // dispensing is still a day that was checked and found empty, and using
      // the newest row would stall the watermark on quiet สถานบริการ.
      const verifiedThrough = clampToToday(range === requested ? range.to : requested.to);
      if (options.historicalBackfill && flushed.remaining > 0) {
        return {
          batchRef, mode: options.mode, rangeFrom: range.from, rangeTo: range.to,
          recordsRead, recordsSent, accepted: flushed.accepted, rejected: flushed.rejected,
          pendingChunks: flushed.remaining, reconciliation,
        };
      }
      if (recovery && !options.historicalBackfill) {
        recovery = { ...recovery, phase: "COMPLETING", verifiedThrough };
        this.recovery.save(recovery);
      }
      await withRetry(
        () =>
          this.client.completeSync({
            batchRef,
            status: complete ? "COMPLETED" : "FAILED",
            recordsRead,
            recordsSent,
            lastVisitDate: complete && !options.historicalBackfill ? verifiedThrough : null,
            errorMessage: complete
              ? null
              : flushed.remaining
                ? `ยังมี ${flushed.remaining} chunk ที่อัปโหลดไม่สำเร็จ`
                : `ตรวจสอบหลังซิงก์: JHCIS ${reconciliation?.expected ?? 0} รายการ ` +
                  `แต่ศูนย์กลางมี ${reconciliation?.central ?? 0} รายการ ` +
                  `(ขาด ${reconciliation?.gap ?? 0})`,
            ...(options.historicalBackfill ? {
              historicalBackfill: {
                ...options.historicalBackfill,
                reconciliationExpected: reconciliation?.expected ?? recordsRead,
                reconciliationCentral: reconciliation?.central ?? recordsRead,
                reconciliationGap: reconciliation?.gap ?? 0,
              },
            } : {}),
          }),
        { label: "sync complete", stopOnSyncPaused: !options.historicalBackfill },
      );

      if (complete && options.historicalBackfill) {
        recordHistoricalBackfillCoverage(options.historicalBackfill, pcucode, this.queue);
        this.queue.clearReceipts(batchRef);
      }

      if (complete && !options.historicalBackfill) {
        const state = loadState();
        saveState({
          ...state,
          lastSyncedVisitDate: verifiedThrough,
          lastSyncAt: new Date().toISOString(),
        });
        if (recovery) {
          if (recovery.supersedesBatchRef) {
            const superseded = deferred.find((candidate) => candidate.batchRef === recovery?.supersedesBatchRef);
            // A narrower or disjoint command replaces execution, but only
            // verified full coverage authorizes deletion of the parked data.
            if (superseded?.pcucode === pcucode && coversRecovery(range, superseded)) {
              this.queue.discardSupersededBatch(superseded.batchRef, range);
              this.recovery.clearDeferred(superseded.batchRef);
            }
          }
          this.recovery.clear();
          this.queue.clearReceipts(batchRef);
        }
      }

      writeStatus({
        phase: complete ? "done" : "error",
        message: complete
          ? `ซิงก์สำเร็จและตรวจสอบครบ ${recordsSent.toLocaleString("th-TH")} รายการ`
          : flushed.remaining
            ? `ยังมี ${flushed.remaining} ชุดข้อมูลที่ส่งไม่สำเร็จ`
            : `ตรวจสอบแล้วยังขาด ${reconciliation?.gap ?? 0} รายการ`,
        syncPhase: complete ? "SUCCESS" : "ERROR",
        pendingChunks: flushed.remaining,
        lastSyncAt: new Date().toISOString(),
        lastProgressAt: new Date().toISOString(),
        lastError: complete ? null : "อัปโหลดไม่ครบ",
      });

      // One line carrying everything needed to find the next bottleneck
      // without adding instrumentation after the fact: where the time went,
      // how fast each stage moved, how deep the queue got, and how much of the
      // run was spent waiting for Central rather than for JHCIS.
      const elapsedMs = Date.now() - runStartedAt;
      const perSecond = (rows: number, ms: number) =>
        ms > 0 ? Math.round((rows / ms) * 1000) : 0;
      log.info("sync finished", {
        batchRef,
        recordsRead,
        recordsSent,
        accepted: flushed.accepted,
        rejected: flushed.rejected,
        pending: flushed.remaining,
        reconciliation,
        metrics: {
          elapsedMs,
          prepareMs: extractStartedAt - runStartedAt,
          extractMs: extractEndedAt - extractStartedAt,
          extractRowsPerSec: perSecond(recordsSent, extractEndedAt - extractStartedAt),
          uploadRowsPerSec: perSecond(flushed.accepted, elapsedMs),
          timeToFirstUploadMs: this.telemetry.firstUploadAt
            ? this.telemetry.firstUploadAt - runStartedAt
            : null,
          uploadRequests: this.telemetry.uploadRequests,
          uploadMsTotal: this.telemetry.uploadMsTotal,
          uploadMsP95: percentile(this.telemetry.uploadDurations, 95),
          retries: this.telemetry.retries,
          peakQueueChunks: this.telemetry.peakQueueChunks,
        },
      });

      return {
        batchRef,
        mode: options.mode,
        rangeFrom: range.from,
        rangeTo: range.to,
        recordsRead,
        recordsSent,
        accepted: flushed.accepted,
        rejected: flushed.rejected,
        pendingChunks: flushed.remaining,
        reconciliation,
      };
    } finally {
      // Cleared on every exit, including a throw: a run that failed is
      // still not in flight, and leaving this set would make the next
      // pause look like a handover from a run that had already ended.
      markRunInFlight(false);
      if (syncPaused()) completePauseHandover();
      await db.close();
    }
  }

  /**
   * Counts the window on both sides and repairs the difference once.
   *
   * A remaining gap that matches the rows the server rejected is not a loss -
   * those rows exist in JHCIS but cannot be stored (an empty drugcode, for
   * example) and their reasons are recorded in sync_rejects. Anything else is
   * reported as a real gap so the batch is not marked successful.
   */
  private async reconcile(input: {
    extractor: UsageExtractor;
    pcucode: string;
    from: string;
    to: string;
    expected: number;
    rejected: number;
    repair?: boolean;
  }): Promise<Reconciliation> {
    const countCentral = async (): Promise<number> => {
      const audit = await withRetry(
        () => this.client.audit({ pcucode: input.pcucode, from: input.from, to: input.to }),
        { label: "post-sync audit" },
      );
      return audit.months.reduce((sum, month) => sum + month.rows, 0);
    };

    writeStatus({ message: "กำลังตรวจสอบความครบถ้วนหลังซิงก์" });

    let central = await countCentral();
    const repairedMonths: string[] = [];
    let repairedRows = 0;

    if (central < input.expected && input.repair !== false) {
      // Narrow the hole down to the months that actually differ, so a repair
      // moves a few hundred rows rather than the whole window again.
      const [localMonths, remote] = await Promise.all([
        input.extractor.monthlyTally(input.pcucode, input.from, input.to),
        withRetry(
          () => this.client.audit({ pcucode: input.pcucode, from: input.from, to: input.to }),
          { label: "post-sync audit detail" },
        ),
      ]);
      const centralByMonth = new Map(remote.months.map((row) => [row.month, row.rows]));

      for (const month of localMonths) {
        if ((centralByMonth.get(month.month) ?? 0) === month.rows) continue;

        const start = `${month.month}-01`;
        const endDate = new Date(`${month.month}-01T00:00:00Z`);
        endDate.setUTCMonth(endDate.getUTCMonth() + 1);
        endDate.setUTCDate(0);
        const end = endDate.toISOString().slice(0, 10);

        log.warn("gap found after sync, repairing month", {
          month: month.month,
          jhcis: month.rows,
          central: centralByMonth.get(month.month) ?? 0,
        });
        writeStatus({ message: `พบข้อมูลขาด กำลังซิงก์ซ้ำเดือน ${month.month}` });

        // reconcile:false - this repair must not start another reconcile loop.
        const repair = await this.run({
          mode: "MANUAL_RANGE",
          from: start,
          to: end,
          reconcile: false,
        });
        repairedMonths.push(month.month);
        repairedRows += repair.recordsSent;
      }

      central = await countCentral();
    }

    const gap = Math.max(0, input.expected - central - input.rejected);
    return {
      expected: input.expected,
      central,
      rejected: input.rejected,
      gap,
      repairedRows,
      repairedMonths,
    };
  }

  /**
   * Compares JHCIS with the central database month by month and re-sends only
   * the months that differ.
   *
   * Every individual batch can report success and the data still end up
   * incomplete - an upload interrupted halfway, a PC restarted mid-run, a
   * migration applied late. Counting both sides is the only honest way to know,
   * and re-sending is safe because every row is keyed deterministically.
   */
  /**
   * Narrows a range to the months Central does not already match.
   *
   * Returns null when every month agrees, which means there is nothing to
   * read at all. Comparison is by row count per month: JHCIS is
   * append-mostly, so a month whose count matches is a month nobody has
   * touched. An edit that leaves the count unchanged would not be noticed
   * here - "ตรวจสอบความครบถ้วน" exists for that, and a range asked for
   * explicitly is read whatever the counts say.
   *
   * A failure to reach Central is not a reason to skip: it falls back to
   * reading the whole range, which is what would have happened anyway.
   */
  /**
   * Records that a range was checked and needed nothing, so progress moves.
   *
   * Uses the ordinary start/complete pair rather than anything new: the centre
   * still decides whether to accept the completion, the batch is visible in
   * the history like any other, and no endpoint exists that would let an agent
   * claim progress without going through it. A batch that reads and sends
   * nothing is the honest description of what happened.
   *
   * Failure here is not fatal. The range genuinely was verified; if the centre
   * could not be told, the next run compares the same months again and says so
   * then. Losing the note is cheaper than failing a run that found no fault.
   */
  private async recordVerifiedRange(
    pcucode: string,
    range: { from: string; to: string },
    mode: SyncMode,
  ): Promise<void> {
    // Only when it would actually move something.
    //
    // Without this, an agent that is fully caught up opens one of these on
    // every scheduled run for ever: hourly, that is 24 batches a day each, and
    // 15 สถานบริการ turn the batch history into 130,000 rows a year that all
    // say "nothing happened". The canary showed the shape of it - 115 of its
    // 136 batches were empty. The watermark is what these exist to advance, so
    // when it is already at or past the end of the range there is nothing to
    // advance and nothing worth recording. A day with new visits still moves
    // `to` forward and still gets its one batch.
    const before = loadState();
    if (before.lastSyncedVisitDate && before.lastSyncedVisitDate >= range.to) {
      log.info("ตรวจครบแล้วและความคืบหน้าอยู่ที่วันนี้อยู่แล้ว ไม่ต้องเปิด batch", {
        through: range.to,
      });
      return;
    }

    const batchRef = nextBatchRef();
    try {
      await withRetry(
        () =>
          this.client.startSync({
            batchRef,
            mode,
            rangeFrom: range.from,
            rangeTo: range.to,
            pcucode,
            recordsRead: 0,
          }),
        { label: "verified range start" },
      );
      await withRetry(
        () =>
          this.client.completeSync({
            batchRef,
            status: "COMPLETED",
            recordsRead: 0,
            recordsSent: 0,
            lastVisitDate: clampToToday(range.to),
            errorMessage: null,
          }),
        { label: "verified range complete" },
      );
      const state = loadState();
      saveState({
        ...state,
        lastSyncedVisitDate: clampToToday(range.to),
        lastSyncAt: new Date().toISOString(),
      });
      log.info("บันทึกว่าตรวจครบถึงวันที่แล้ว", { through: range.to, batchRef });
    } catch (error) {
      log.warn("บันทึกผลการตรวจกับศูนย์กลางไม่สำเร็จ จะตรวจใหม่รอบหน้า", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async narrowToMissing(
    extractor: UsageExtractor,
    pcucode: string,
    range: { from: string; to: string },
  ): Promise<{ from: string; to: string } | null> {
    let local: Array<{ month: string; rows: number }>;
    let remote: Array<{ month: string; rows: number }>;
    try {
      [local, remote] = await Promise.all([
        extractor.monthlyTally(pcucode, range.from, range.to),
        withRetry(() => this.client.audit({ pcucode, from: range.from, to: range.to }), {
          label: "audit",
        }).then((response) => response.months),
      ]);
    } catch (error) {
      log.warn("เทียบจำนวนกับศูนย์กลางไม่สำเร็จ จะดึงทั้งช่วงตามปกติ", {
        error: error instanceof Error ? error.message : String(error),
      });
      return range;
    }

    const centralByMonth = new Map(remote.map((row) => [row.month, row.rows]));
    const differing = local
      .filter((row) => (centralByMonth.get(row.month) ?? 0) !== row.rows)
      .map((row) => row.month)
      .sort();

    if (!differing.length) return null;

    // Span the differing months, clamped to what was asked for: a month is
    // read whole because that is the resolution the counts are compared at.
    const first = `${differing[0]}-01`;
    const lastMonth = new Date(`${differing[differing.length - 1]}-01T00:00:00Z`);
    lastMonth.setUTCMonth(lastMonth.getUTCMonth() + 1);
    lastMonth.setUTCDate(0);
    const last = lastMonth.toISOString().slice(0, 10);

    const from = first > range.from ? first : range.from;
    const to = last < range.to ? last : range.to;
    log.info("ดึงเฉพาะเดือนที่ยังไม่ตรงกัน", { months: differing, from, to });
    return { from, to };
  }

  /**
   * Month-by-month reconciliation against the centre.
   *
   * Refused while paused. The repair it launches goes through run(), which is
   * guarded, so nothing could ever have been written - but the canary showed
   * it still walking 203 months of JHCIS and calling the centre's audit
   * endpoint for each of them while the สถานบริการ was supposed to be
   * stopped. A paused clinic's database server should not be doing work on
   * behalf of a reset that is deliberately excluding it.
   */
  async verify(options: { from?: string | null; to?: string | null; repair?: boolean } = {}): Promise<{
    checked: number;
    mismatched: Array<{ month: string; jhcis: number; central: number }>;
    /** months still different after a repair attempt (rows JHCIS holds but central rejects) */
    unresolved: Array<{ month: string; jhcis: number; central: number }>;
    repaired: number;
    /** set when nothing was examined, so nobody reads "0 months" as "all fine" */
    skipped: "PAUSED" | null;
  }> {
    if (syncPaused()) {
      log.info("ข้ามการตรวจสอบความครบถ้วนเพราะถูกหยุดโดยผู้ดูแลระบบส่วนกลาง");
      writeStatus({ message: pausedMessage(), lastError: null });
      // "checked 0 months" followed by "complete" is a true sentence and a
      // false impression: nothing was compared, so nothing may be claimed
      // about completeness. The caller is told which of the two happened.
      return { checked: 0, mismatched: [], unresolved: [], repaired: 0, skipped: "PAUSED" };
    }
    const db = new JhcisConnection();
    try {
      const { report, mapping } = await new SchemaInspector(db).inspect();
      if (!mapping || !report.pcucode) throw new Error("อ่านโครงสร้าง JHCIS ไม่สำเร็จ");
      const pcucode = report.pcucode;
      if (pcucode !== this.credential.expectedPcucode) {
        throw new Error(
          `pcucode ของ JHCISDB (${pcucode}) ไม่ตรงกับสถานบริการที่ลงทะเบียนไว้`,
        );
      }

      const extractor = new UsageExtractor(db, mapping);
      const [min, max] = await Promise.all([
        extractor.minUsageDate(pcucode),
        extractor.maxUsageDate(pcucode),
      ]);
      const from = options.from ?? min ?? today();
      const to = options.to ?? max ?? today();

      writeStatus({
        phase: "starting",
        syncPhase: "VERIFYING",
        message: `กำลังตรวจสอบความครบถ้วน ${from} ถึง ${to}`,
        rangeFrom: from,
        rangeTo: to,
        lastProgressAt: new Date().toISOString(),
      });

      const [local, remote] = await Promise.all([
        extractor.monthlyTally(pcucode, from, to),
        withRetry(() => this.client.audit({ pcucode, from, to }), { label: "audit" }),
      ]);

      const centralByMonth = new Map(remote.months.map((row) => [row.month, row.rows]));
      const mismatched = local
        .map((row) => ({
          month: row.month,
          jhcis: row.rows,
          central: centralByMonth.get(row.month) ?? 0,
        }))
        .filter((row) => row.jhcis !== row.central);

      log.info("verify finished", {
        from,
        to,
        months: local.length,
        mismatched: mismatched.length,
      });

      let repaired = 0;
      const unresolved: Array<{ month: string; jhcis: number; central: number }> = [];

      if (options.repair !== false && mismatched.length) {
        await db.close();
        for (const gap of mismatched) {
          const start = `${gap.month}-01`;
          const endDate = new Date(`${gap.month}-01T00:00:00Z`);
          endDate.setUTCMonth(endDate.getUTCMonth() + 1);
          endDate.setUTCDate(0);
          const end = endDate.toISOString().slice(0, 10);
          log.info("repairing month", { month: gap.month, jhcis: gap.jhcis, central: gap.central });
          const result = await this.run({ mode: "MANUAL_RANGE", from: start, to: end });
          repaired += result.recordsSent;
        }

        // Re-check once. A month that still differs cannot be fixed by sending
        // it again - JHCIS holds rows the central server refuses (an empty
        // drugcode, for example) - so it is reported instead of retried
        // forever on every future run.
        const after = await withRetry(() => this.client.audit({ pcucode, from, to }), {
          label: "audit re-check",
        });
        const afterByMonth = new Map(after.months.map((row) => [row.month, row.rows]));
        for (const gap of mismatched) {
          const central = afterByMonth.get(gap.month) ?? 0;
          if (central !== gap.jhcis) {
            unresolved.push({ month: gap.month, jhcis: gap.jhcis, central });
          }
        }
        if (unresolved.length) {
          log.warn("months that could not be reconciled", { unresolved });
        }
      }

      writeStatus({
        phase: mismatched.length ? "done" : "done",
        message: mismatched.length
          ? `ซ่อมข้อมูล ${mismatched.length} เดือน (${repaired.toLocaleString("th-TH")} รายการ)`
          : "ข้อมูลครบถ้วนตรงกับ JHCIS",
      });

      return { checked: local.length, mismatched, unresolved, repaired, skipped: null };
    } finally {
      await db.close().catch(() => undefined);
    }
  }

  /**
   * Heartbeat with the current schema report; never carries credentials.
   * Returns the central-approved config so the caller can react to a manual
   * "Sync Now" request (the server cannot call into this LAN).
   */
  async heartbeat(
    status: "ONLINE" | "SYNCING" | "ERROR",
    lastError?: string,
    /**
     * Set when a sync run has just finished, whatever it found. Central
     * decides whether a "sync now" is still outstanding by comparing the
     * request against the last run, and a run that found nothing to fetch
     * opens no batch - so without this it was never counted, and the same
     * request started a sync again on every heartbeat.
     */
    syncRanAt?: string,
  ): Promise<AgentConfigResponse> {
    const db = new JhcisConnection();
    let jhcisConnected = false;
    let report = null;

    // The whole health check is bounded, not just its parts. A JHCIS that
    // accepts the connection and then stops answering used to hold this await
    // open for as long as it liked, and because the heartbeat is sent further
    // down, the agent went silent - process alive, nothing in the log, and the
    // web calling it offline with no way to say why. The link being down is
    // exactly what a heartbeat is for; it must never be what stops one.
    try {
      await db.probe(JHCIS_PROBE_TIMEOUT_MS);
      jhcisConnected = true;
      report = (
        await withDeadline(
          new SchemaInspector(db).inspect(),
          JHCIS_PROBE_TIMEOUT_MS,
          "อ่านโครงสร้าง JHCIS",
        )
      ).report;
    } catch (error) {
      log.warn("JHCIS not reachable during heartbeat", {
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      // Not awaited: closing waits on the same connection that just failed to
      // answer, and the heartbeat below must go out now.
      void db.close();
    }

    // Recorded whether or not JHCIS answered, so a screen can tell "checked a
    // moment ago and it is down" from "never checked".
    writeStatus({
      jhcisState: jhcisConnected ? "CONNECTED" : "UNREACHABLE",
      jhcisConnected,
      jhcisCheckedAt: new Date().toISOString(),
    });

    const queue = new OfflineQueue(dataDir());
    const quarantine = queue.quarantineSummary();
    const persistedBackfill = loadHistoricalBackfill();
    writeStatus({ centralAttemptAt: new Date().toISOString() });

    let response;
    try {
      response = await this.client.heartbeat({
      agentVersion: AGENT_VERSION,
      // The machine's own name. This used to send installationId, so every
      // screen showed a generated id where an operator expected to see which
      // PC this is; installationId still travels in its own field and stays
      // the stable identity Central knows the installation by.
      hostname: machineHostname(),
      installationId: this.credential.installationId,
      status,
      jhcisConnected,
      pcucode: report?.pcucode ?? this.credential.expectedPcucode,
      mysqlVersion: report?.mysqlVersion ?? null,
      jhcisVersion: report?.jhcisVersion ?? null,
      schemaReport: report,
      lastError: lastError ?? null,
      pendingBatches: queue.count("PENDING"),
      queueTelemetry: {
        pending: queue.count("PENDING"),
        failed: queue.count("FAILED"),
        quarantineTotal: quarantine.total,
        quarantineCovered: quarantine.covered,
        quarantineUnresolved: quarantine.unresolved,
      },
      ...(persistedBackfill?.coverageReport
        ? { historicalBackfillReport: persistedBackfill.coverageReport }
        : {}),
      ...(syncRanAt ? { syncRanAt } : {}),
      network: await resolveNetworkIdentity(this.credential.centralApiUrl),
      // Which build this is and what it can do. Three different v1.1.7 builds
      // all reported "1.1.7", one of which destroyed Thai text, and the centre
      // had no way to tell them apart when deciding whether a fleet-wide
      // update was safe.
      buildId: AGENT_BUILD_ID,
      capabilities: AGENT_CAPABILITIES,
      syncStartDate: syncStartDate(),
      ...globalSyncStartDateHeartbeatReport(),
      // Reporting only. What the centre accepts is decided by the centre; this
      // just lets an operator see whether the instruction has landed yet.
      effectiveSyncState: effectiveSyncState(),
      appliedControlRevision: loadState().appliedControlRevision ?? 0,
      // The updater's progress - a command from the centre, or the machine's
      // own scheduled check - sent only when it differs from what was last
      // sent, so an idle fleet costs the centre nothing here.
      ...(() => {
        const report = buildUpdateReport({ checkedAt: loadStatus().updateCheckedAt ?? null });
        const fingerprint = reportFingerprint(report);
        if (fingerprint === lastUpdateReportSent) return {};
        return { update: report };
      })(),
      });
    } catch (error) {
      // The attempt stands; the acknowledgement does not. Nothing after this
      // will describe the link as connected.
      writeStatus(this.centralFailure(error));
      throw error;
    }

    log.debug("heartbeat acknowledged", { config: response.config });
    const reportedCoverage = persistedBackfill?.coverageReport;
    if (reportedCoverage && response.config.historicalBackfillReportAccepted) {
      clearHistoricalBackfill(reportedCoverage.requestId);
    }
    writeStatus({ ...this.centralAck(), pendingChunks: queue.count("PENDING") });
    // Acknowledged, so what was sent is now what the centre holds.
    lastUpdateReportSent = reportFingerprint(
      buildUpdateReport({ checkedAt: loadStatus().updateCheckedAt ?? null }),
    );
    this.adoptCentralWatermark(response.config.lastSyncedVisitDate);
    applyControlInstruction(response.config);
    applyGlobalSyncStartDatePolicy(response.config, queue);
    // A remote update, if the centre handed one down. Written to disk first -
    // that file is what the SYSTEM task acts on - then the task is asked to
    // run now; if it cannot be asked, its own schedule finds the file within
    // the half hour. Independent of pause: a paused clinic can still be fixed.
    const command = response.config.updateCommand;
    if (
      command &&
      typeof command.id === "string" &&
      typeof command.agentId === "string" &&
      typeof command.targetVersion === "string"
    ) {
      const accepted = acceptUpdateCommand({
        id: command.id,
        agentId: command.agentId,
        targetVersion: command.targetVersion,
        assetName: String(command.assetName ?? ""),
        size: typeof command.size === "number" ? command.size : null,
        sha256: String(command.sha256 ?? "").toLowerCase(),
        manifestAssetName: String(command.manifestAssetName ?? ""),
        manifestSha256: String(command.manifestSha256 ?? "").toLowerCase(),
      }, this.credential.agentId);
      if (accepted.accepted) {
        lastUpdateReportSent = null; // report the new state on the next heartbeat
        void requestUpdateTaskRun();
      }
    }
    return response.config;
  }

  /**
   * Trusts the central watermark whenever it is behind this agent's own.
   *
   * The agent decides where an incremental run starts from its local state, so
   * data removed at the centre - an administrator clearing a range for a
   * สถานบริการ - would never be collected again: the agent still believes it
   * delivered that window, and nothing would ever contradict it.
   *
   * Central knows what it actually holds, so when it reports an older
   * watermark than the local one, the local one is wrong and is pulled back to
   * match. Only ever backwards: a central value that is ahead means another
   * machine delivered rows this agent has not read, which is not this agent's
   * cue to skip them.
   */
  private adoptCentralWatermark(central: string | null): void {
    const state = loadState();
    const local = state.lastSyncedVisitDate;
    if (local === central) return;
    if (central !== null && (local === null || central >= local)) return;

    log.info("ปรับ watermark ตามศูนย์กลาง (ข้อมูลปลายทางถูกล้างบางส่วน)", {
      local,
      central,
    });
    saveState({ ...state, lastSyncedVisitDate: central });
  }
}

export type { SchemaMapping };
