import { describe, expect, it, vi } from "vitest";

import {
  AccountEmailDeliveryError,
  buildAccountEmailMessage,
  deliverAccountAction,
  developmentAccountActionResult,
  type AccountEmailMessage,
} from "@/lib/services/account-email";
import {
  sendAccountEmailWithResend,
  type ResendEmailClient,
} from "@/lib/services/account-email-resend";

const VERIFY_SUBJECT = "ยืนยันอีเมลสำหรับ Drug Data Center Sankamphaeng";
const RESET_SUBJECT = "ตั้งรหัสผ่านใหม่ — Drug Data Center Sankamphaeng";

function fakeResendClient(
  implementation: ResendEmailClient["emails"]["send"],
): ResendEmailClient {
  return { emails: { send: implementation } };
}

describe("account email delivery", () => {
  it("keeps the loopback development fallback when no Resend key exists", async () => {
    const delivery = await deliverAccountAction(
      {
        email: "owner@example.test",
        purpose: "EMAIL_VERIFY",
        rawToken: "verify-token",
      },
      {
        nodeEnv: "development",
        apiKey: undefined,
        emailFrom: undefined,
        baseUrl: "http://127.0.0.1:3000",
      },
    );

    expect(delivery).toMatchObject({
      mode: "LOCAL_DEVELOPMENT",
      recipient: "ow***@example.test",
      actionUrl: "http://127.0.0.1:3000/verify-email?token=verify-token",
    });
    expect(developmentAccountActionResult(delivery, "development")).toEqual({
      developmentActionUrl:
        "http://127.0.0.1:3000/verify-email?token=verify-token",
    });
  });

  it("uses Resend in Local when the key and sender are configured", async () => {
    let sent: AccountEmailMessage | undefined;
    const delivery = await deliverAccountAction(
      {
        email: "owner@example.test",
        purpose: "EMAIL_VERIFY",
        rawToken: "verify-token",
      },
      {
        nodeEnv: "development",
        apiKey: "local-api-key",
        emailFrom: "Drug Data Center <mail@example.test>",
        baseUrl: "http://127.0.0.1:3000",
        sendResend: async (message) => {
          sent = message;
          return { messageId: "email-123" };
        },
      },
    );

    expect(delivery).toEqual({
      mode: "RESEND",
      recipient: "ow***@example.test",
      messageId: "email-123",
    });
    expect(sent).toMatchObject({
      from: "Drug Data Center <mail@example.test>",
      to: "owner@example.test",
      subject: VERIFY_SUBJECT,
    });
    expect(developmentAccountActionResult(delivery, "development")).toEqual({});
  });

  it("fails closed on a partial Local provider configuration", async () => {
    await expect(
      deliverAccountAction(
        {
          email: "owner@example.test",
          purpose: "EMAIL_VERIFY",
          rawToken: "verify-token",
        },
        {
          nodeEnv: "development",
          apiKey: "local-api-key",
          emailFrom: undefined,
          baseUrl: "http://127.0.0.1:3000",
        },
      ),
    ).rejects.toMatchObject({ code: "CONFIGURATION" });
  });

  it("fails closed in Production when provider configuration is missing", async () => {
    await expect(
      deliverAccountAction(
        {
          email: "owner@example.test",
          purpose: "EMAIL_VERIFY",
          rawToken: "verify-token",
        },
        {
          nodeEnv: "production",
          apiKey: undefined,
          emailFrom: undefined,
          baseUrl: "https://drug.example.test",
        },
      ),
    ).rejects.toMatchObject({ code: "CONFIGURATION" });
  });

  it("never returns the Production action URL after provider delivery", async () => {
    const delivery = await deliverAccountAction(
      {
        email: "owner@example.test",
        purpose: "PASSWORD_RESET",
        rawToken: "reset-token",
      },
      {
        nodeEnv: "production",
        apiKey: "production-api-key",
        emailFrom: "Drug Data Center <mail@example.test>",
        baseUrl: "https://drug.example.test",
        sendResend: async () => ({ messageId: "email-456" }),
      },
    );

    expect(delivery).toEqual({
      mode: "RESEND",
      recipient: "ow***@example.test",
      messageId: "email-456",
    });
    expect(JSON.stringify(delivery)).not.toContain("reset-token");
    expect(developmentAccountActionResult(delivery, "production")).toEqual({});
  });

  it.each([
    ["http://drug.example.test", "production"],
    ["http://127.0.0.1:3000", "production"],
    ["https://drug.example.test/path", "production"],
    ["https://drug.example.test?redirect=bad", "production"],
    ["https://drug.example.test", "development"],
  ])("rejects an untrusted %s base URL in %s", async (baseUrl, nodeEnv) => {
    await expect(
      deliverAccountAction(
        {
          email: "owner@example.test",
          purpose: "EMAIL_VERIFY",
          rawToken: "verify-token",
        },
        {
          nodeEnv,
          apiKey: "api-key",
          emailFrom: "mail@example.test",
          baseUrl,
          sendResend: async () => ({ messageId: "must-not-send" }),
        },
      ),
    ).rejects.toMatchObject({ code: "CONFIGURATION" });
  });

  it("builds the approved verification email without account internals", () => {
    const message = buildAccountEmailMessage({
      email: "owner@example.test",
      emailFrom: "Drug Data Center <mail@example.test>",
      purpose: "EMAIL_VERIFY",
      actionUrl: "http://127.0.0.1:3000/verify-email?token=verify-token",
    });

    expect(message.subject).toBe(VERIFY_SUBJECT);
    expect(message.text).toContain("24 ชั่วโมง");
    expect(message.text).toContain("หากคุณไม่ได้สมัครสมาชิก");
    expect(message.html).toContain(
      "http://127.0.0.1:3000/verify-email?token=verify-token",
    );
    expect(JSON.stringify(message)).not.toMatch(/password_hash|token_hash|user_id|facility_id/i);
  });

  it("builds the approved reset email without passwords or account internals", () => {
    const message = buildAccountEmailMessage({
      email: "owner@example.test",
      emailFrom: "Drug Data Center <mail@example.test>",
      purpose: "PASSWORD_RESET",
      actionUrl: "http://127.0.0.1:3000/reset-password?token=reset-token",
    });

    expect(message.subject).toBe(RESET_SUBJECT);
    expect(message.text).toContain("1 ชั่วโมง");
    expect(message.text).toContain("หากคุณไม่ได้ขอตั้งรหัสผ่านใหม่");
    expect(message.html).toContain(
      "http://127.0.0.1:3000/reset-password?token=reset-token",
    );
    expect(JSON.stringify(message)).not.toMatch(
      /new password|password_hash|token_hash|user_id|facility_id/i,
    );
  });

  it("maps the real Resend boundary payload and returns only its message id", async () => {
    let received: AccountEmailMessage | undefined;
    const client = fakeResendClient(async (message) => {
      received = message;
      return { data: { id: "resend-message-1" }, error: null };
    });
    const message = buildAccountEmailMessage({
      email: "owner@example.test",
      emailFrom: "mail@example.test",
      purpose: "EMAIL_VERIFY",
      actionUrl: "http://127.0.0.1:3000/verify-email?token=verify-token",
    });

    await expect(
      sendAccountEmailWithResend(message, { apiKey: "api-key" }, client),
    ).resolves.toEqual({ messageId: "resend-message-1" });
    expect(received).toEqual(message);
  });

  it("maps a returned provider error to a safe delivery error", async () => {
    const client = fakeResendClient(async () => ({
      data: null,
      error: { name: "validation_error", message: "provider-secret-detail" },
    }));
    const message = buildAccountEmailMessage({
      email: "owner@example.test",
      emailFrom: "mail@example.test",
      purpose: "EMAIL_VERIFY",
      actionUrl: "http://127.0.0.1:3000/verify-email?token=verify-token",
    });

    const error = await sendAccountEmailWithResend(
      message,
      { apiKey: "api-key" },
      client,
    ).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(AccountEmailDeliveryError);
    expect(error).toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
    expect(String(error)).not.toContain("provider-secret-detail");
    expect(String(error)).not.toContain("verify-token");
  });

  it("maps a thrown provider failure without leaking its details", async () => {
    const client = fakeResendClient(
      vi.fn(async () => {
        throw new Error("transport-secret-detail");
      }),
    );
    const message = buildAccountEmailMessage({
      email: "owner@example.test",
      emailFrom: "mail@example.test",
      purpose: "PASSWORD_RESET",
      actionUrl: "http://127.0.0.1:3000/reset-password?token=reset-token",
    });

    const error = await sendAccountEmailWithResend(
      message,
      { apiKey: "api-key" },
      client,
    ).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(AccountEmailDeliveryError);
    expect(error).toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
    expect(String(error)).not.toContain("transport-secret-detail");
    expect(String(error)).not.toContain("reset-token");
  });
});
