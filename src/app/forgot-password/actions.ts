"use server";

import { headers } from "next/headers";

import { ACCOUNT_RECOVERY_RULE, rateLimit } from "@/lib/security/rate-limit";
import {
  GENERIC_ACCOUNT_ACTION_RESPONSE,
  requestPasswordReset,
} from "@/lib/services/account-recovery";
import { clientIp } from "@/lib/services/audit";

export interface ForgotPasswordState { success?: string; error?: string }

export async function forgotPasswordAction(
  _previous: ForgotPasswordState,
  formData: FormData,
): Promise<ForgotPasswordState> {
  const identifier = String(formData.get("identifier") ?? "").trim().toLowerCase();
  const ip = clientIp(await headers());
  const limit = rateLimit(`forgot:${ip ?? "unknown"}`, ACCOUNT_RECOVERY_RULE);
  if (!limit.allowed) return { success: GENERIC_ACCOUNT_ACTION_RESPONSE };
  try {
    await requestPasswordReset(identifier, ip);
  } catch (error) {
    console.error("[account-recovery] password reset request unavailable", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return { success: GENERIC_ACCOUNT_ACTION_RESPONSE };
}
