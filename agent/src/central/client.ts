/**
 * HTTPS client for the Central API.
 *
 * Every request is signed with HMAC-SHA256 over
 *   METHOD \n path \n timestamp \n nonce \n sha256(body)
 * exactly as defined in src/lib/shared/canonical.ts, which the central server
 * uses to verify. Outbound only - the agent never listens on a port.
 */
import { randomBytes } from "node:crypto";

import {
  AGENT_HEADERS,
  buildSigningString,
  signRequest,
  type AgentConfigResponse,
  type HeartbeatRequest,
  type HistoricalBackfillContext,
  type SyncUploadRequest,
  type SyncUploadResponse,
} from "@shared/canonical";

import { AGENT_VERSION, type AgentCredentialFile } from "../config";
import { log } from "../logger";

export class CentralApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /**
     * Seconds the server asked us to wait, from Retry-After. Present on 429
     * and on a 503 that names a time. Honouring it matters when several
     * รพ.สต. are syncing at once: backing off by our own guess would have them
     * all return together, which is the collision the header exists to
     * prevent.
     */
    readonly retryAfterSeconds: number | null = null,
  ) {
    super(message);
    this.name = "CentralApiError";
  }

  /** 4xx other than 408/429 will never succeed on retry. */
  get permanent(): boolean {
    return this.status >= 400 && this.status < 500 && this.status !== 408 && this.status !== 429;
  }
}

const RETRYABLE_NETWORK = /ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|fetch failed/i;

/**
 * Retry-After, in seconds. The header may be a number of seconds or an HTTP
 * date; both are accepted, and anything else is ignored rather than guessed
 * at. Capped at five minutes so a malformed or hostile value cannot park an
 * agent for hours.
 */
export function parseRetryAfter(header: string | null): number | null {
  if (!header) return null;
  const trimmed = header.trim();

  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds, 300);

  const when = Date.parse(trimmed);
  if (Number.isNaN(when)) return null;
  return Math.min(300, Math.max(0, Math.round((when - Date.now()) / 1000)));
}

export class CentralClient {
  constructor(
    private readonly baseUrl: string,
    private readonly credential?: Pick<AgentCredentialFile, "keyId" | "secret">,
  ) {}

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    if (!this.credential) throw new Error("Agent credential is required for this call");

    const payload = body === undefined ? "" : JSON.stringify(body);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const nonce = randomBytes(16).toString("hex");
    const signature = signRequest(
      this.credential.secret,
      buildSigningString({ method, path, timestamp, nonce, body: payload }),
    );

    const response = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        [AGENT_HEADERS.key]: this.credential.keyId,
        [AGENT_HEADERS.timestamp]: timestamp,
        [AGENT_HEADERS.nonce]: nonce,
        [AGENT_HEADERS.signature]: signature,
        [AGENT_HEADERS.version]: AGENT_VERSION,
      },
      body: payload || undefined,
    });

    const text = await response.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }

    if (!response.ok) {
      const error = (parsed as { error?: { code?: string; message?: string } } | null)?.error;
      throw new CentralApiError(
        response.status,
        error?.code ?? "HTTP_ERROR",
        error?.message ?? `${response.status} ${response.statusText}`,
        parseRetryAfter(response.headers.get("retry-after")),
      );
    }

    return parsed as T;
  }

  /** Unsigned: exchanges the one-time enrollment token for a credential. */
  async enroll(input: {
    token: string;
    hostname: string;
    installationId: string;
    pcucode: string | null;
  }): Promise<{
    agentId: string;
    keyId: string;
    secret: string;
    facility: { id: string; code: string; name: string; pcucode: string };
    syncIntervalMinutes: number;
    reprocessDays: number;
  }> {
    const response = await fetch(`${this.baseUrl}/api/agent/enroll`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...input, agentVersion: AGENT_VERSION }),
    });
    const parsed = (await response.json().catch(() => null)) as
      | { error?: { code?: string; message?: string } }
      | Record<string, unknown>
      | null;

    if (!response.ok) {
      const error = (parsed as { error?: { code?: string; message?: string } })?.error;
      throw new CentralApiError(
        response.status,
        error?.code ?? "HTTP_ERROR",
        error?.message ?? "Enrollment failed",
      );
    }
    return parsed as never;
  }

  heartbeat(body: HeartbeatRequest): Promise<{ ok: boolean; config: AgentConfigResponse; serverTime: string }> {
    return this.request("POST", "/api/agent/heartbeat", body);
  }

  config(): Promise<AgentConfigResponse> {
    return this.request("GET", "/api/agent/config");
  }

  startSync(body: {
    batchRef: string;
    mode: "INITIAL" | "INCREMENTAL" | "MANUAL_RANGE" | "RETRY";
    rangeFrom: string | null;
    rangeTo: string | null;
    pcucode: string;
    recordsRead: number;
    supersedesBatchRef?: string;
    checkOnly?: boolean;
    resumeExisting?: boolean;
    orphanSourceBatchRefs?: string[];
    historicalBackfill?: HistoricalBackfillContext;
  }): Promise<{
    batchId: string; resumed: boolean; uploadChunkSize: number;
    supersededBatchRef?: string; checkedOnly?: boolean; alreadyCompleted?: boolean;
  }> {
    return this.request("POST", "/api/agent/sync/start", body);
  }

  upload(body: SyncUploadRequest): Promise<SyncUploadResponse> {
    return this.request("POST", "/api/agent/sync/upload", body);
  }

  /** Asks central how many rows it holds per month, to find gaps. */
  audit(body: {
    pcucode: string;
    from: string;
    to: string;
  }): Promise<{ months: Array<{ month: string; rows: number }> }> {
    return this.request("POST", "/api/agent/sync/audit", body);
  }

  completeSync(body: {
    batchRef: string;
    status: "COMPLETED" | "FAILED" | "ABORTED";
    recordsRead: number;
    recordsSent: number;
    lastVisitDate: string | null;
    errorMessage?: string | null;
    historicalBackfill?: HistoricalBackfillContext & {
      reconciliationExpected: number;
      reconciliationCentral: number;
      reconciliationGap: number;
      retryable?: boolean;
    };
  }): Promise<{ ok: boolean }> {
    return this.request("POST", "/api/agent/sync/complete", body);
  }
}

/** Exponential backoff with jitter; gives up on permanent 4xx immediately. */
export async function withRetry<T>(
  operation: () => Promise<T>,
  options: {
    attempts?: number;
    baseDelayMs?: number;
    label: string;
    /** counted so a run can report how much of its time went on retries */
    onRetry?: () => void;
    /** New recovery flows may obey an administrative pause immediately. */
    stopOnSyncPaused?: boolean;
  } = { label: "request" },
): Promise<T> {
  const attempts = options.attempts ?? Number(process.env.AGENT_RETRY_ATTEMPTS ?? 5);
  const baseDelay = options.baseDelayMs ?? Number(process.env.AGENT_RETRY_BASE_MS ?? 2000);

  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      const permanent = error instanceof CentralApiError && error.permanent;
      const administrativelyPaused =
        options.stopOnSyncPaused &&
        error instanceof CentralApiError &&
        error.code === "SYNC_PAUSED_BY_ADMIN";
      const networkIssue = error instanceof Error && RETRYABLE_NETWORK.test(error.message);

      if (administrativelyPaused || permanent || (attempt === attempts && !networkIssue)) throw error;
      if (attempt === attempts) throw error;

      // The server's own instruction wins over our backoff curve: it knows
      // when it will be ready and we do not.
      const askedFor =
        error instanceof CentralApiError && error.retryAfterSeconds !== null
          ? error.retryAfterSeconds * 1000
          : null;
      const delay =
        askedFor ?? Math.round(baseDelay * 2 ** (attempt - 1) * (0.75 + Math.random() * 0.5));
      options.onRetry?.();
      log.warn(`${options.label} failed, retrying`, {
        attempt,
        delayMs: delay,
        honouredRetryAfter: askedFor !== null,
        status: error instanceof CentralApiError ? error.status : undefined,
        error: error instanceof Error ? error.message : String(error),
      });
      await new Promise((done) => setTimeout(done, delay));
    }
  }
  throw lastError;
}
