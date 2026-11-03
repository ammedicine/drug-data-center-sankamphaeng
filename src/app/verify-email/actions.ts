"use server";

import { headers } from "next/headers";

import { emailVerificationErrorMessage } from "@/lib/auth/email-verification-ui";
import { ACCOUNT_TOKEN_CONSUME_RULE, rateLimit } from "@/lib/security/rate-limit";
import { AccountTokenError, verifyEmailToken } from "@/lib/services/account-recovery";
import { clientIp } from "@/lib/services/audit";
import { sha256 } from "@/lib/ids";

export interface VerifyEmailState {
  success?: string;
  error?: string;
}

export async function verifyEmailAction(
  _previous: VerifyEmailState,
  formData: FormData,
): Promise<VerifyEmailState> {
  const token = String(formData.get("token") ?? "");
  const ip = clientIp(await headers());
  if (
    !token ||
    !rateLimit(
      `verify:${ip ?? "unknown"}:${sha256(token)}`,
      ACCOUNT_TOKEN_CONSUME_RULE,
    ).allowed
  ) {
    return { error: emailVerificationErrorMessage("INVALID_OR_USED") };
  }

  try {
    await verifyEmailToken(token, { ip });
    return { success: "ยืนยันอีเมลเรียบร้อยแล้ว" };
  } catch (error) {
    const failure =
      error instanceof AccountTokenError && error.code === "EXPIRED_TOKEN"
        ? "EXPIRED_TOKEN"
        : "INVALID_OR_USED";
    return { error: emailVerificationErrorMessage(failure) };
  }
}
