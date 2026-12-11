import { closeSync, fsyncSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export class VerifyAcknowledgementStore {
  private readonly path: string;

  constructor(directory: string, private readonly agentId: string) {
    this.path = join(directory, "verify-acknowledgement.json");
  }

  load(): { requestId: string; confirmed: boolean } | undefined {
    try {
      const value = JSON.parse(readFileSync(this.path, "utf8")) as { agentId: string; requestId: string; confirmed?: boolean } | null;
      if (value?.agentId === this.agentId && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.000Z$/.test(value.requestId) &&
        Number.isFinite(Date.parse(value.requestId))) return { requestId: value.requestId, confirmed: value.confirmed === true };
    } catch (error) {
      // A missing or torn acknowledgement is no evidence of success. Central
      // still owns the outstanding request and can safely deliver it again.
      if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  save(requestId: string, confirmed = false): void {
    const temp = `${this.path}.${process.pid}.tmp`;
    const fd = openSync(temp, "w");
    try {
      writeFileSync(fd, JSON.stringify({ agentId: this.agentId, requestId, confirmed }), "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, this.path);
  }

  settle(transmitted: string, serverPending: string | null | undefined): void {
    // A server that does not return this field has not negotiated the extension.
    if (serverPending !== undefined && serverPending !== transmitted) {
      const latest = this.load();
      if (latest?.requestId === transmitted && !latest.confirmed) this.save(transmitted, true);
    }
  }
}
