import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

import {
  ACCOUNT_TOKEN_PURPOSES,
  accountTokenHash,
  assessAccountToken,
  createAccountToken,
} from "@/lib/auth/account-token";
import { maskEmail, normalizeAccountEmail } from "@/lib/auth/email";
import { emailVerificationErrorMessage } from "@/lib/auth/email-verification-ui";
import { validatePasswordStrength } from "@/lib/auth/password";
import {
  buildAccountActionDelivery,
  developmentAccountActionResult,
} from "@/lib/services/account-email";
import { GENERIC_ACCOUNT_ACTION_RESPONSE } from "@/lib/services/account-recovery";

describe("auth recovery primitives", () => {
  it("requires and normalizes a real registration email", () => {
    expect(normalizeAccountEmail("  Person@Example.COM ")).toBe("person@example.com");
    expect(() => normalizeAccountEmail("")).toThrow("กรุณากรอกอีเมล");
    expect(() => normalizeAccountEmail("not-an-email")).toThrow("รูปแบบอีเมลไม่ถูกต้อง");
    expect(() => normalizeAccountEmail("person@rpst-05957.local")).toThrow(
      "ต้องใช้อีเมลจริง",
    );
  });

  it("creates a raw token while persisting only its SHA-256 lookup hash", () => {
    const issued = createAccountToken();
    expect(issued.rawToken).toMatch(/^[A-Za-z0-9_-]{40,}$/);
    expect(issued.tokenHash).toBe(accountTokenHash(issued.rawToken));
    expect(issued.tokenHash).toMatch(/^[a-f0-9]{64}$/);
    expect(issued.tokenHash).not.toContain(issued.rawToken);
  });

  it("accepts only matching-purpose unused unexpired tokens", () => {
    const now = new Date("2026-10-29T10:00:00Z");
    const eligible = {
      purpose: "EMAIL_VERIFY" as const,
      usedAt: null,
      expiresAt: new Date("2026-10-29T11:00:00Z"),
    };

    expect(assessAccountToken(eligible, "EMAIL_VERIFY", now)).toBe("ELIGIBLE");
    expect(assessAccountToken(eligible, "PASSWORD_RESET", now)).toBe("WRONG_PURPOSE");
    expect(assessAccountToken({ ...eligible, usedAt: now }, "EMAIL_VERIFY", now)).toBe("USED");
    expect(
      assessAccountToken(
        { ...eligible, expiresAt: new Date("2026-10-29T09:59:59Z") },
        "EMAIL_VERIFY",
        now,
      ),
    ).toBe("EXPIRED");
  });

  it("logs only a masked local recipient and a localhost action URL", () => {
    const delivery = buildAccountActionDelivery({
      email: "person@example.com",
      purpose: "PASSWORD_RESET",
      rawToken: "secret-token",
      nodeEnv: "development",
      baseUrl: "http://127.0.0.1:3000",
    });
    expect(delivery.recipient).toBe("pe****@example.com");
    expect(delivery.mode).toBe("LOCAL_DEVELOPMENT");
    expect(delivery.actionUrl).toBe("http://127.0.0.1:3000/reset-password?token=secret-token");
  });

  it("returns a loopback action URL only for local development delivery", () => {
    const delivery = buildAccountActionDelivery({
      email: "person@example.com",
      purpose: "EMAIL_VERIFY",
      rawToken: "secret-token",
      nodeEnv: "development",
      baseUrl: "http://127.0.0.1:3000",
    });

    expect(developmentAccountActionResult(delivery, "development")).toEqual({
      developmentActionUrl:
        "http://127.0.0.1:3000/verify-email?token=secret-token",
    });
  });

  it("strips raw action URLs from Production-facing results", () => {
    const localDelivery = {
      mode: "LOCAL_DEVELOPMENT" as const,
      recipient: "pe****@example.com",
      actionUrl: "http://127.0.0.1:3000/verify-email?token=secret-token",
    };

    expect(developmentAccountActionResult(localDelivery, "production")).toEqual({});
  });

  it("fails closed in production when no real provider is configured", () => {
    expect(() =>
      buildAccountActionDelivery({
        email: "person@example.com",
        purpose: "EMAIL_VERIFY",
        rawToken: "secret-token",
        nodeEnv: "production",
      }),
    ).toThrow("ไม่ได้กำหนดผู้ให้บริการอีเมล");
  });

  it("refuses to place a local plaintext token in a non-loopback URL", () => {
    expect(() =>
      buildAccountActionDelivery({
        email: "person@example.com",
        purpose: "EMAIL_VERIFY",
        rawToken: "secret-token",
        nodeEnv: "development",
        baseUrl: "https://example.com",
      }),
    ).toThrow("localhost");
  });

  it("constrains the persistence purposes to the two approved values", () => {
    expect(ACCOUNT_TOKEN_PURPOSES).toEqual(["EMAIL_VERIFY", "PASSWORD_RESET"]);
  });

  it("generates a distinct token for each attempt", () => {
    expect(createAccountToken().rawToken).not.toBe(createAccountToken().rawToken);
  });

  it("hash lookup is deterministic", () => {
    expect(accountTokenHash("same-token")).toBe(accountTokenHash("same-token"));
  });

  it("treats expiry at the current instant as expired", () => {
    const now = new Date("2026-10-29T10:00:00Z");
    expect(
      assessAccountToken(
        { purpose: "PASSWORD_RESET", usedAt: null, expiresAt: now },
        "PASSWORD_RESET",
        now,
      ),
    ).toBe("EXPIRED");
  });

  it("masks a delivery recipient instead of exposing the full address", () => {
    expect(maskEmail("person@example.com")).toBe("pe****@example.com");
  });

  it("reuses the established password policy", () => {
    expect(validatePasswordStrength("short")).toContain("10");
    expect(validatePasswordStrength("longbutnodigits")).toContain("ตัวเลข");
    expect(validatePasswordStrength("ValidPassword123")).toBeNull();
  });

  it("submits every recovery form through an explicit submit button", () => {
    for (const file of [
      "src/app/forgot-password/forgot-password-form.tsx",
      "src/app/reset-password/reset-password-form.tsx",
      "src/app/verify-email/verify-email-form.tsx",
    ]) {
      expect(readFileSync(file, "utf8")).toContain('type="submit"');
    }
  });

  it("uses one generic public response that does not reveal account existence", () => {
    expect(GENERIC_ACCOUNT_ACTION_RESPONSE).toContain("หากพบบัญชี");
    expect(GENERIC_ACCOUNT_ACTION_RESPONSE).not.toMatch(/ไม่พบบัญชี|ไม่มีบัญชี|example@/);
  });

  it("shows a distinct message for expired verification links", () => {
    expect(emailVerificationErrorMessage("EXPIRED_TOKEN")).toBe(
      "ลิงก์ยืนยันอีเมลหมดอายุแล้ว",
    );
  });

  it("uses one safe message for invalid and already-used verification links", () => {
    expect(emailVerificationErrorMessage("INVALID_OR_USED")).toBe(
      "ลิงก์ยืนยันอีเมลไม่ถูกต้องหรือถูกใช้งานแล้ว",
    );
  });

  it("keeps the required registration and verification UX copy visible", () => {
    const registration = readFileSync("src/app/register/register-form.tsx", "utf8");
    const resend = readFileSync(
      "src/app/resend-verification/resend-verification-form.tsx",
      "utf8",
    );
    const verification = readFileSync("src/app/verify-email/verify-email-form.tsx", "utf8");

    expect(registration).toContain("สมัครสมาชิกเรียบร้อย");
    expect(registration).toContain("กรุณายืนยันอีเมลก่อนใช้งานระบบกู้คืนรหัสผ่าน");
    expect(registration).toContain(
      "การยืนยันอีเมลและการอนุมัติบัญชีจากผู้ดูแลระบบเป็นคนละขั้นตอน",
    );
    expect(registration).toContain("เปิดลิงก์ยืนยันอีเมลสำหรับทดสอบ");
    expect(registration).toContain("ส่งลิงก์ยืนยันอีเมลอีกครั้ง");
    expect(resend).toContain("เปิดลิงก์ยืนยันอีเมลสำหรับทดสอบ");
    expect(verification).toContain("ไปหน้าเข้าสู่ระบบ");
    expect(verification).toContain("ส่งลิงก์ยืนยันใหม่");
  });

  it("keeps administrative approval separate from email verification", () => {
    const source = readFileSync("src/app/(app)/admin/actions.ts", "utf8");
    const start = source.indexOf("export async function toggleUserAction");
    const end = source.indexOf("/**", start);
    const toggleUserAction = source.slice(start, end);

    expect(toggleUserAction).toContain("isActive: nextActive");
    expect(toggleUserAction).toContain("approvedAt: new Date()");
    expect(toggleUserAction).not.toContain("emailVerifiedAt");
  });

  it("replaces admin-chosen resets with scoped system-generated temporary credentials", () => {
    const actions = readFileSync("src/app/(app)/admin/actions.ts", "utf8");
    const service = readFileSync("src/lib/services/admin-temporary-password.ts", "utf8");
    const updateStart = actions.indexOf("export async function updateUserAction");
    const updateEnd = actions.indexOf("export async function issueTemporaryPasswordAction");
    expect(actions).toContain("adminTemporaryPasswordService.issue");
    expect(actions.slice(updateStart, updateEnd)).not.toContain('formData.get("password")');
    expect(service).toContain('action: "USER_TEMP_PASSWORD_ISSUED"');
    expect(service).toContain("current.sessionEpoch + 1");
    expect(service).toContain('actor.role === "FACILITY_ADMIN"');
  });
});
