import { readFileSync } from "node:fs";

import bcrypt from "bcryptjs";
import dotenv from "dotenv";
import mysql from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { accountTokenHash } from "@/lib/auth/account-token";

const local = dotenv.parse(readFileSync(".env.local"));
const localUrl = new URL(local.DATABASE_URL);
if (!["127.0.0.1", "localhost"].includes(localUrl.hostname)) throw new Error("local DB required");
if (localUrl.pathname.slice(1) !== "sdc_fleet_central") throw new Error("local DB required");
process.env.DATABASE_URL = local.DATABASE_URL;
delete process.env.DATABASE_CA_FILE;

const TEST_USER_ID = "auth_recovery_local_test";
const TEST_EMAIL = "auth-recovery@example.test";
const OLD_PASSWORD = "OldPassword123";
const NEW_PASSWORD = "NewPassword456";

let sql: mysql.Connection;
let recovery: typeof import("@/lib/services/account-recovery");

async function tokenRows() {
  const [rows] = await sql.query<mysql.RowDataPacket[]>(
    "SELECT id, purpose, token_hash, expires_at, used_at FROM account_tokens WHERE user_id=? ORDER BY created_at, id",
    [TEST_USER_ID],
  );
  return rows;
}

describe.sequential("auth recovery against isolated local Central DB", () => {
  beforeAll(async () => {
    sql = await mysql.createConnection(local.DATABASE_URL);
    await sql.execute("DELETE FROM account_tokens WHERE user_id=?", [TEST_USER_ID]);
    await sql.execute("DELETE FROM account_tokens WHERE user_id='missing_auth_user'");
    await sql.execute("DELETE FROM audit_logs WHERE actor_id=?", [TEST_USER_ID]);
    await sql.execute("DELETE FROM users WHERE id=?", [TEST_USER_ID]);
    await sql.execute(
      "INSERT INTO users (id, username, email, password_hash, full_name, role, is_active, session_epoch) VALUES (?, ?, ?, ?, ?, 'USER', 0, 41)",
      [TEST_USER_ID, "auth-recovery-test", TEST_EMAIL, await bcrypt.hash(OLD_PASSWORD, 4), "Auth Recovery Test"],
    );
    recovery = await import("@/lib/services/account-recovery");
  });

  afterAll(async () => {
    await sql.execute("DELETE FROM account_tokens WHERE user_id=?", [TEST_USER_ID]);
    await sql.execute("DELETE FROM account_tokens WHERE user_id='missing_auth_user'");
    await sql.execute("DELETE FROM audit_logs WHERE actor_id=?", [TEST_USER_ID]);
    await sql.execute("DELETE FROM users WHERE id=?", [TEST_USER_ID]);
    await sql.end();
  });

  it("issues EMAIL_VERIFY as a hashed database token", async () => {
    const issued = await recovery.issueAccountToken({ userId: TEST_USER_ID, purpose: "EMAIL_VERIFY" });
    const rows = await tokenRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].purpose).toBe("EMAIL_VERIFY");
    expect(rows[0].token_hash).not.toBe(issued.rawToken);
  });

  it("fails closed instead of issuing a token for a missing user", async () => {
    await expect(
      recovery.issueAccountToken({ userId: "missing_auth_user", purpose: "EMAIL_VERIFY" }),
    ).rejects.toMatchObject({ code: "INELIGIBLE_ACCOUNT" });
  });

  it("new EMAIL_VERIFY terminally supersedes only the prior EMAIL_VERIFY", async () => {
    const reset = await recovery.issueAccountToken({ userId: TEST_USER_ID, purpose: "PASSWORD_RESET" });
    await recovery.issueAccountToken({ userId: TEST_USER_ID, purpose: "EMAIL_VERIFY" });
    const rows = await tokenRows();
    expect(rows.filter((r) => r.purpose === "EMAIL_VERIFY" && r.used_at === null)).toHaveLength(1);
    expect(rows.find((r) => r.token_hash === accountTokenHash(reset.rawToken))?.used_at).toBeNull();
  });

  it("returns the latest local verification URL while superseding the older URL", async () => {
    const log = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const first = await recovery.requestEmailVerification(TEST_EMAIL);
    const second = await recovery.requestEmailVerification(TEST_EMAIL);
    log.mockRestore();

    expect(first.developmentActionUrl).toMatch(
      /^http:\/\/(127\.0\.0\.1|localhost):3000\/verify-email\?token=/,
    );
    expect(second.developmentActionUrl).toMatch(
      /^http:\/\/(127\.0\.0\.1|localhost):3000\/verify-email\?token=/,
    );
    expect(second.developmentActionUrl).not.toBe(first.developmentActionUrl);

    const firstToken = new URL(first.developmentActionUrl!).searchParams.get("token")!;
    await expect(recovery.verifyEmailToken(firstToken)).rejects.toMatchObject({
      code: "USED_TOKEN",
    });
  });

  it("keeps the generic no-account result free of a development URL", async () => {
    expect(await recovery.requestEmailVerification("missing@example.test")).toEqual({});
  });

  it("rejects a wrong-purpose token", async () => {
    const verify = await recovery.issueAccountToken({ userId: TEST_USER_ID, purpose: "EMAIL_VERIFY" });
    await expect(recovery.resetPasswordWithToken(verify.rawToken, NEW_PASSWORD)).rejects.toMatchObject({ code: "WRONG_PURPOSE" });
  });

  it("rejects an expired token without cleanup mutation", async () => {
    const issued = await recovery.issueAccountToken({ userId: TEST_USER_ID, purpose: "EMAIL_VERIFY", ttlMs: 1, now: new Date("2026-01-01T00:00:00Z") });
    await expect(recovery.verifyEmailToken(issued.rawToken, { now: new Date("2026-01-01T00:00:01Z") })).rejects.toMatchObject({ code: "EXPIRED_TOKEN" });
    const rows = await tokenRows();
    expect(rows.find((r) => r.token_hash === accountTokenHash(issued.rawToken))?.used_at).toBeNull();
  });

  it("verification sets email_verified_at without approving the account", async () => {
    const issued = await recovery.issueAccountToken({ userId: TEST_USER_ID, purpose: "EMAIL_VERIFY" });
    await recovery.verifyEmailToken(issued.rawToken);
    const [rows] = await sql.query<mysql.RowDataPacket[]>("SELECT email_verified_at, is_active FROM users WHERE id=?", [TEST_USER_ID]);
    expect(rows[0].email_verified_at).toBeTruthy();
    expect(rows[0].is_active).toBe(0);
  });

  it("verification token is single use", async () => {
    const issued = await recovery.issueAccountToken({ userId: TEST_USER_ID, purpose: "EMAIL_VERIFY" });
    await recovery.verifyEmailToken(issued.rawToken);
    await expect(recovery.verifyEmailToken(issued.rawToken)).rejects.toMatchObject({ code: "USED_TOKEN" });
  });

  it("an inactive account receives no usable password reset token", async () => {
    await sql.execute("DELETE FROM account_tokens WHERE user_id=? AND purpose='PASSWORD_RESET'", [TEST_USER_ID]);
    await recovery.requestPasswordReset(TEST_EMAIL);
    const rows = await tokenRows();
    expect(rows.filter((r) => r.purpose === "PASSWORD_RESET")).toHaveLength(0);
  });

  it("verified active account can request reset without exposing recipient", async () => {
    await sql.execute("UPDATE users SET is_active=1, email_verified_at=NOW() WHERE id=?", [TEST_USER_ID]);
    const log = vi.spyOn(console, "info").mockImplementation(() => undefined);
    await recovery.requestPasswordReset(TEST_EMAIL);
    expect((await tokenRows()).filter((r) => r.purpose === "PASSWORD_RESET" && r.used_at === null)).toHaveLength(1);
    expect(JSON.stringify(log.mock.calls)).not.toContain(TEST_EMAIL);
    log.mockRestore();
  });

  it("new PASSWORD_RESET invalidates only older PASSWORD_RESET", async () => {
    const verify = await recovery.issueAccountToken({ userId: TEST_USER_ID, purpose: "EMAIL_VERIFY" });
    await recovery.issueAccountToken({ userId: TEST_USER_ID, purpose: "PASSWORD_RESET" });
    const latest = await recovery.issueAccountToken({ userId: TEST_USER_ID, purpose: "PASSWORD_RESET" });
    const rows = await tokenRows();
    expect(rows.find((r) => r.token_hash === accountTokenHash(verify.rawToken))?.used_at).toBeNull();
    expect(rows.find((r) => r.token_hash === accountTokenHash(latest.rawToken))?.used_at).toBeNull();
    expect(rows.filter((r) => r.purpose === "PASSWORD_RESET" && r.used_at === null)).toHaveLength(1);
  });

  it("serializes concurrent same-purpose issuance to one eligible token", async () => {
    await Promise.all([
      recovery.issueAccountToken({ userId: TEST_USER_ID, purpose: "PASSWORD_RESET" }),
      recovery.issueAccountToken({ userId: TEST_USER_ID, purpose: "PASSWORD_RESET" }),
    ]);
    const rows = await tokenRows();
    expect(rows.filter((r) => r.purpose === "PASSWORD_RESET" && r.used_at === null)).toHaveLength(1);
  });

  it("reuses the existing password policy", async () => {
    const issued = await recovery.issueAccountToken({ userId: TEST_USER_ID, purpose: "PASSWORD_RESET" });
    await expect(recovery.resetPasswordWithToken(issued.rawToken, "short")).rejects.toThrow("อย่างน้อย 10");
  });

  it("reset atomically changes hash and session epoch", async () => {
    const issued = await recovery.issueAccountToken({ userId: TEST_USER_ID, purpose: "PASSWORD_RESET" });
    const [before] = await sql.query<mysql.RowDataPacket[]>("SELECT password_hash, session_epoch FROM users WHERE id=?", [TEST_USER_ID]);
    await recovery.resetPasswordWithToken(issued.rawToken, NEW_PASSWORD);
    const [after] = await sql.query<mysql.RowDataPacket[]>("SELECT password_hash, session_epoch FROM users WHERE id=?", [TEST_USER_ID]);
    expect(after[0].password_hash).not.toBe(before[0].password_hash);
    expect(after[0].session_epoch).not.toBe(before[0].session_epoch);
    expect(await bcrypt.compare(OLD_PASSWORD, after[0].password_hash)).toBe(false);
    expect(await bcrypt.compare(NEW_PASSWORD, after[0].password_hash)).toBe(true);
  });

  it("reset token is single use", async () => {
    const issued = await recovery.issueAccountToken({ userId: TEST_USER_ID, purpose: "PASSWORD_RESET" });
    await recovery.resetPasswordWithToken(issued.rawToken, OLD_PASSWORD);
    await expect(recovery.resetPasswordWithToken(issued.rawToken, NEW_PASSWORD)).rejects.toMatchObject({ code: "USED_TOKEN" });
  });

  it("writes lifecycle audit records without raw token data", async () => {
    const [rows] = await sql.query<mysql.RowDataPacket[]>("SELECT action, metadata FROM audit_logs WHERE actor_id=?", [TEST_USER_ID]);
    expect(rows.some((r) => r.action === "USER_EMAIL_VERIFIED")).toBe(true);
    expect(rows.some((r) => r.action === "USER_PASSWORD_RECOVERY_COMPLETE")).toBe(true);
    expect(JSON.stringify(rows)).not.toMatch(/[A-Za-z0-9_-]{43}/);
  });
});
