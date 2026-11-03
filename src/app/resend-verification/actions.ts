"use server";

import { headers } from "next/headers";

import { ACCOUNT_RECOVERY_RULE, rateLimit } from "@/lib/security/rate-limit";
import {
  GENERIC_ACCOUNT_ACTION_RESPONSE,
  requestEmailVerification,
} from "@/lib/services/account-recovery";
import { clientIp } from "@/lib/services/audit";

export interface ResendVerificationState {
  success?: string;
  developmentVerificationUrl?: string;
}

export async function resendVerificationAction(
  _previous: ResendVerificationState,
  formData: FormData,
): Promise<ResendVerificationState> {
  const email = String(formData.get("email") ?? "");
  const ip = clientIp(await headers());
  let developmentVerificationUrl: string | undefined;

  if (rateLimit(`verify-resend:${ip ?? "unknown"}`, ACCOUNT_RECOVERY_RULE).allowed) {
    try {
      const result = await requestEmailVerification(email, ip);
      developmentVerificationUrl = result.developmentActionUrl;
    } catch (error) {
      console.error("[account-recovery] verification request unavailable", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return { success: GENERIC_ACCOUNT_ACTION_RESPONSE, developmentVerificationUrl };
}
