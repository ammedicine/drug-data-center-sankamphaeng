import { readFileSync } from "node:fs";

import dotenv from "dotenv";
import mysql from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const sessionMock = vi.hoisted(() => ({ setSessionCookie: vi.fn() }));
const navigationMock = vi.hoisted(() => ({
  redirect: vi.fn((url: string) => {
    throw new Error(`REDIRECT:${url}`);
  }),
}));

vi.mock("next/headers", () => ({
  headers: async () => new Headers({ "x-forwarded-for": "127.0.0.250" }),
}));
vi.mock("next/navigation", () => navigationMock);
vi.mock("@/lib/auth/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth/session")>()),
  setSessionCookie: sessionMock.setSessionCookie,
}));

const local = dotenv.parse(readFileSync(".env.local"));
const localUrl = new URL(local.DATABASE_URL);
if (!["127.0.0.1", "localhost"].includes(localUrl.hostname)) throw new Error("local DB required");
if (localUrl.pathname.slice(1) !== "sdc_fleet_central") throw new Error("local DB required");
process.env.DATABASE_URL = local.DATABASE_URL;
delete process.env.DATABASE_CA_FILE;

const TEST_USERNAME = "registration-action-test";
const TEST_EMAIL = "registration-action@example.test";
const TEST_FACILITY_ID = "registration_action_facility";

let sql: mysql.Connection;
let registerAction: typeof import("@/app/register/actions").registerAction;
let resendVerificationAction: typeof import("@/app/resend-verification/actions").resendVerificationAction;
let verifyEmailAction: typeof import("@/app/verify-email/actions").verifyEmailAction;
let loginAction: typeof import("@/app/login/actions").loginAction;
let facilityCode: string;
let facilityName: string;
let firstVerificationUrl: string;
let latestVerificationUrl: string;

function validForm(): FormData {
  const form = new FormData();
  form.set("fullName", "Registration Action Test");
  form.set("position", "Test Operator");
  form.set("username", TEST_USERNAME);
  form.set("email", TEST_EMAIL);
  form.set("facilityCode", facilityCode);
  form.set("facilityName", facilityName);
  form.set("password", "ValidPassword123");
  form.set("confirmPassword", "ValidPassword123");
  return form;
}

async function cleanTestUser(): Promise<void> {
  const [rows] = await sql.query<mysql.RowDataPacket[]>(
    "SELECT id FROM users WHERE username=? OR email=?",
    [TEST_USERNAME, TEST_EMAIL],
  );
  for (const row of rows) {
    await sql.execute("DELETE FROM account_tokens WHERE user_id=?", [row.id]);
    await sql.execute("DELETE FROM audit_logs WHERE actor_id=?", [row.id]);
    await sql.execute("DELETE FROM users WHERE id=?", [row.id]);
  }
}

describe.sequential("registration action against isolated local Central DB", () => {
  beforeAll(async () => {
    sql = await mysql.createConnection(local.DATABASE_URL);
    await cleanTestUser();
    await sql.execute("DELETE FROM facilities WHERE id=?", [TEST_FACILITY_ID]);
    facilityCode = "99998";
    facilityName = "Registration Action Local Fixture";
    await sql.execute(
      "INSERT INTO facilities (id, code, jhcis_pcucode, name, province, district) VALUES (?, 'REG-ACTION-TEST', ?, ?, 'เชียงใหม่', 'สันกำแพง')",
      [TEST_FACILITY_ID, facilityCode, facilityName],
    );
    registerAction = (await import("@/app/register/actions")).registerAction;
    resendVerificationAction = (
      await import("@/app/resend-verification/actions")
    ).resendVerificationAction;
    verifyEmailAction = (await import("@/app/verify-email/actions")).verifyEmailAction;
    loginAction = (await import("@/app/login/actions")).loginAction;
  });

  afterAll(async () => {
    await cleanTestUser();
    await sql.execute("DELETE FROM facilities WHERE id=?", [TEST_FACILITY_ID]);
    await sql.end();
  });

  it("returns safe values and no secrets on validation failure", async () => {
    const form = validForm();
    form.set("confirmPassword", "DifferentPassword456");

    const state = await registerAction({}, form);

    expect(state.error).toBe("รหัสผ่านทั้งสองช่องไม่ตรงกัน");
    expect(state.values).toMatchObject({
      username: TEST_USERNAME,
      email: TEST_EMAIL,
      fullName: "Registration Action Test",
      position: "Test Operator",
      facilityCode,
      facilityName,
    });
    expect(JSON.stringify(state)).not.toContain("ValidPassword123");
    expect(JSON.stringify(state)).not.toContain("DifferentPassword456");
  });

  it("keeps the existing successful registration and verification flow", async () => {
    const delivery = vi.spyOn(console, "info").mockImplementation(() => undefined);

    const state = await registerAction({}, validForm());

    delivery.mockRestore();
    expect(state.success, JSON.stringify(state)).toContain(`บัญชี "${TEST_USERNAME}"`);
    expect(state.error).toBeUndefined();
    expect(state.developmentVerificationUrl).toMatch(
      /^http:\/\/(127\.0\.0\.1|localhost):3000\/verify-email\?token=/,
    );
    firstVerificationUrl = state.developmentVerificationUrl!;

    const [users] = await sql.query<mysql.RowDataPacket[]>(
      "SELECT id, is_active, email_verified_at FROM users WHERE username=? AND email=?",
      [TEST_USERNAME, TEST_EMAIL],
    );
    expect(users).toHaveLength(1);
    expect(users[0].is_active).toBe(0);
    expect(users[0].email_verified_at).toBeNull();

    const [tokens] = await sql.query<mysql.RowDataPacket[]>(
      "SELECT purpose, token_hash FROM account_tokens WHERE user_id=?",
      [users[0].id],
    );
    expect(tokens).toHaveLength(1);
    expect(tokens[0].purpose).toBe("EMAIL_VERIFY");
    expect(tokens[0].token_hash).toMatch(/^[a-f0-9]{64}$/);
  });

  it("resend keeps the generic response while returning a new local verification URL", async () => {
    const delivery = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const form = new FormData();
    form.set("email", TEST_EMAIL);

    const state = await resendVerificationAction({}, form);

    delivery.mockRestore();
    expect(state.success).toContain("หากพบบัญชี");
    expect(state.developmentVerificationUrl).toMatch(
      /^http:\/\/(127\.0\.0\.1|localhost):3000\/verify-email\?token=/,
    );
    expect(state.developmentVerificationUrl).not.toBe(firstVerificationUrl);
    latestVerificationUrl = state.developmentVerificationUrl!;

    const oldToken = new URL(firstVerificationUrl).searchParams.get("token")!;
    const recovery = await import("@/lib/services/account-recovery");
    await expect(recovery.verifyEmailToken(oldToken)).rejects.toMatchObject({
      code: "USED_TOKEN",
    });
  });

  it("resend does not expose account existence for an unknown email", async () => {
    const form = new FormData();
    form.set("email", "missing-registration@example.test");

    const state = await resendVerificationAction({}, form);

    expect(state.success).toContain("หากพบบัญชี");
    expect(state.developmentVerificationUrl).toBeUndefined();
  });

  it("verifies the latest link without approving the account", async () => {
    const form = new FormData();
    form.set("token", new URL(latestVerificationUrl).searchParams.get("token")!);

    const state = await verifyEmailAction({}, form);

    expect(state.success).toBe("ยืนยันอีเมลเรียบร้อยแล้ว");
    const [users] = await sql.query<mysql.RowDataPacket[]>(
      "SELECT email_verified_at, is_active, approved_at FROM users WHERE username=?",
      [TEST_USERNAME],
    );
    expect(users[0].email_verified_at).toBeTruthy();
    expect(users[0].is_active).toBe(0);
    expect(users[0].approved_at).toBeNull();
  });

  it("reports a reused verification link without exposing token details", async () => {
    const token = new URL(latestVerificationUrl).searchParams.get("token")!;
    const form = new FormData();
    form.set("token", token);

    const state = await verifyEmailAction({}, form);

    expect(state.error).toBe("ลิงก์ยืนยันอีเมลไม่ถูกต้องหรือถูกใช้งานแล้ว");
    expect(JSON.stringify(state)).not.toContain(token);
  });

  it("allows the separately approved and verified account to login and request recovery", async () => {
    await sql.execute(
      "UPDATE users SET is_active=1, approved_at=NOW() WHERE username=?",
      [TEST_USERNAME],
    );
    sessionMock.setSessionCookie.mockClear();
    navigationMock.redirect.mockClear();
    const form = new FormData();
    form.set("identifier", TEST_USERNAME);
    form.set("password", "ValidPassword123");

    await expect(loginAction({}, form)).rejects.toThrow("REDIRECT:/dashboard");
    expect(sessionMock.setSessionCookie).toHaveBeenCalledOnce();

    const recovery = await import("@/lib/services/account-recovery");
    const delivery = vi.spyOn(console, "info").mockImplementation(() => undefined);
    await recovery.requestPasswordReset(TEST_EMAIL);
    delivery.mockRestore();
    const [tokens] = await sql.query<mysql.RowDataPacket[]>(
      "SELECT purpose FROM account_tokens WHERE user_id=(SELECT id FROM users WHERE username=?) AND purpose='PASSWORD_RESET' AND used_at IS NULL",
      [TEST_USERNAME],
    );
    expect(tokens).toHaveLength(1);
  });

  it("reports an expired verification link distinctly", async () => {
    const [users] = await sql.query<mysql.RowDataPacket[]>(
      "SELECT id FROM users WHERE username=?",
      [TEST_USERNAME],
    );
    const recovery = await import("@/lib/services/account-recovery");
    const expired = await recovery.issueAccountToken({
      userId: users[0].id,
      purpose: "EMAIL_VERIFY",
      ttlMs: 1,
      now: new Date("2026-01-01T00:00:00Z"),
    });
    const form = new FormData();
    form.set("token", expired.rawToken);

    const state = await verifyEmailAction({}, form);

    expect(state.error).toBe("ลิงก์ยืนยันอีเมลหมดอายุแล้ว");
    expect(JSON.stringify(state)).not.toContain(expired.rawToken);
  });
});
