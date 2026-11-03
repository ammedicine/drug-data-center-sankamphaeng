import type { AccountTokenPurpose } from "@/lib/auth/account-token";
import { maskEmail } from "@/lib/auth/email";

import {
  AccountEmailDeliveryError,
  sendAccountEmailWithResend,
} from "./account-email-resend";

export { AccountEmailDeliveryError } from "./account-email-resend";

interface DeliveryInput {
  email: string;
  purpose: AccountTokenPurpose;
  rawToken: string;
  nodeEnv?: string;
  baseUrl?: string;
}

export type AccountActionDelivery =
  | {
      mode: "LOCAL_DEVELOPMENT";
      recipient: string;
      actionUrl: string;
    }
  | {
      mode: "RESEND";
      recipient: string;
      messageId: string;
    };

export interface AccountActionRequestResult {
  developmentActionUrl?: string;
}

export interface AccountEmailMessage {
  from: string;
  to: string;
  subject: string;
  html: string;
  text: string;
}

type ResendSender = typeof sendAccountEmailWithResend;

export interface AccountEmailRuntime {
  nodeEnv?: string;
  apiKey?: string;
  emailFrom?: string;
  baseUrl?: string;
  sendResend?: ResendSender;
}

function safeConfigurationError(): AccountEmailDeliveryError {
  return new AccountEmailDeliveryError("CONFIGURATION");
}

function trustedBaseUrl(nodeEnv: string | undefined, value: string | undefined): string {
  const production = nodeEnv === "production";
  const raw = value?.trim() || (production ? "" : "http://127.0.0.1:3000");
  if (!raw) throw safeConfigurationError();

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw safeConfigurationError();
  }

  const isLoopback = ["127.0.0.1", "localhost"].includes(parsed.hostname);
  const hasUnexpectedParts =
    Boolean(parsed.username || parsed.password || parsed.search || parsed.hash) ||
    !["", "/"].includes(parsed.pathname);
  if (hasUnexpectedParts) throw safeConfigurationError();
  if (production) {
    if (parsed.protocol !== "https:" || isLoopback) throw safeConfigurationError();
  } else if (parsed.protocol !== "http:" || !isLoopback) {
    throw safeConfigurationError();
  }
  return parsed.origin;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

export function buildAccountEmailMessage(input: {
  email: string;
  emailFrom: string;
  purpose: AccountTokenPurpose;
  actionUrl: string;
}): AccountEmailMessage {
  const verification = input.purpose === "EMAIL_VERIFY";
  const subject = verification
    ? "ยืนยันอีเมลสำหรับ Drug Data Center Sankamphaeng"
    : "ตั้งรหัสผ่านใหม่ — Drug Data Center Sankamphaeng";
  const heading = verification ? "ยืนยันอีเมลของคุณ" : "ตั้งรหัสผ่านใหม่";
  const explanation = verification
    ? "กรุณาใช้ลิงก์นี้เพื่อยืนยันอีเมลสำหรับบัญชี Drug Data Center Sankamphaeng"
    : "เราได้รับคำขอให้ตั้งรหัสผ่านใหม่สำหรับบัญชี Drug Data Center Sankamphaeng";
  const expiry = verification
    ? "ลิงก์นี้มีอายุ 24 ชั่วโมง"
    : "ลิงก์นี้มีอายุ 1 ชั่วโมง";
  const ignore = verification
    ? "หากคุณไม่ได้สมัครสมาชิก โปรดละเว้นอีเมลฉบับนี้"
    : "หากคุณไม่ได้ขอตั้งรหัสผ่านใหม่ โปรดละเว้นอีเมลฉบับนี้";
  const button = verification ? "ยืนยันอีเมล" : "ตั้งรหัสผ่านใหม่";
  const safeUrl = escapeHtml(input.actionUrl);

  return {
    from: input.emailFrom,
    to: input.email,
    subject,
    text: `${heading}\n\n${explanation}\n\n${input.actionUrl}\n\n${expiry}\n${ignore}`,
    html: [
      '<div style="font-family:Arial,sans-serif;line-height:1.6;color:#17252f">',
      `<h2>${heading}</h2>`,
      `<p>${explanation}</p>`,
      `<p><a href="${safeUrl}" style="display:inline-block;padding:10px 18px;background:#087a70;color:#fff;text-decoration:none;border-radius:6px">${button}</a></p>`,
      `<p>${expiry}</p>`,
      `<p>${ignore}</p>`,
      "</div>",
    ].join(""),
  };
}

function runtimeFromEnvironment(): AccountEmailRuntime {
  return {
    nodeEnv: process.env.NODE_ENV,
    apiKey: process.env.RESEND_API_KEY,
    emailFrom: process.env.EMAIL_FROM,
    baseUrl: process.env.AUTH_PUBLIC_BASE_URL,
  };
}

export function buildAccountActionDelivery(
  input: DeliveryInput,
): Extract<AccountActionDelivery, { mode: "LOCAL_DEVELOPMENT" }> {
  if ((input.nodeEnv ?? process.env.NODE_ENV) === "production") {
    throw new Error("ไม่ได้กำหนดผู้ให้บริการอีเมลสำหรับ Production");
  }
  const base = (input.baseUrl ?? process.env.AUTH_PUBLIC_BASE_URL ?? "http://127.0.0.1:3000").replace(
    /\/$/,
    "",
  );
  const parsed = new URL(base);
  if (!(["127.0.0.1", "localhost"].includes(parsed.hostname) && parsed.protocol === "http:")) {
    throw new Error("Local account action URLs must use http://localhost or http://127.0.0.1");
  }
  const path = input.purpose === "EMAIL_VERIFY" ? "/verify-email" : "/reset-password";
  return {
    mode: "LOCAL_DEVELOPMENT",
    recipient: maskEmail(input.email),
    actionUrl: `${base}${path}?token=${encodeURIComponent(input.rawToken)}`,
  };
}

/**
 * The browser may receive a raw action URL only from the loopback-only local
 * delivery adapter, and never when the runtime identifies itself as Production.
 */
export function developmentAccountActionResult(
  delivery: AccountActionDelivery,
  nodeEnv = process.env.NODE_ENV,
): AccountActionRequestResult {
  if (nodeEnv === "production" || delivery.mode !== "LOCAL_DEVELOPMENT") return {};
  const url = new URL(delivery.actionUrl);
  if (url.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(url.hostname)) {
    return {};
  }
  return { developmentActionUrl: delivery.actionUrl };
}

/** Provider-neutral boundary. Local development intentionally emits only a localhost URL. */
export async function deliverAccountAction(
  input: DeliveryInput,
  providedRuntime?: AccountEmailRuntime,
): Promise<AccountActionDelivery> {
  const runtime = providedRuntime ?? runtimeFromEnvironment();
  const baseUrl = trustedBaseUrl(runtime.nodeEnv, runtime.baseUrl ?? input.baseUrl);
  const actionPath = input.purpose === "EMAIL_VERIFY" ? "/verify-email" : "/reset-password";
  const actionUrl = `${baseUrl}${actionPath}?token=${encodeURIComponent(input.rawToken)}`;
  const apiKey = runtime.apiKey?.trim();

  if (!apiKey) {
    if (runtime.nodeEnv === "production") throw safeConfigurationError();
    const delivery: AccountActionDelivery = {
      mode: "LOCAL_DEVELOPMENT",
      recipient: maskEmail(input.email),
      actionUrl,
    };
    console.info("[account-email] local action", delivery);
    return delivery;
  }

  const emailFrom = runtime.emailFrom?.trim();
  if (!emailFrom) throw safeConfigurationError();
  const message = buildAccountEmailMessage({
    email: input.email,
    emailFrom,
    purpose: input.purpose,
    actionUrl,
  });
  const sender = runtime.sendResend ?? sendAccountEmailWithResend;
  const sent = await sender(message, { apiKey });
  return {
    mode: "RESEND",
    recipient: maskEmail(input.email),
    messageId: sent.messageId,
  };
}
