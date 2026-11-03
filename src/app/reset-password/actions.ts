"use server";

import { headers } from "next/headers";

import { ACCOUNT_TOKEN_CONSUME_RULE, rateLimit } from "@/lib/security/rate-limit";
import { resetPasswordWithToken } from "@/lib/services/account-recovery";
import { clientIp } from "@/lib/services/audit";
import { sha256 } from "@/lib/ids";

export interface ResetPasswordState { success?: string; error?: string }
export async function resetPasswordAction(
  _previous: ResetPasswordState,
  formData: FormData,
): Promise<ResetPasswordState> {
  const token = String(formData.get("token") ?? "");
  const password = String(formData.get("password") ?? "");
  const confirm = String(formData.get("confirmPassword") ?? "");
  if (!token) return { error: "ลิงก์ไม่ถูกต้องหรือหมดอายุ" };
  if (password !== confirm) return { error: "รหัสผ่านทั้งสองช่องไม่ตรงกัน" };
  const ip = clientIp(await headers());
  if (!rateLimit(`reset:${ip ?? "unknown"}:${sha256(token)}`, ACCOUNT_TOKEN_CONSUME_RULE).allowed) {
    return { error: "พยายามบ่อยเกินไป กรุณารอแล้วลองใหม่" };
  }
  try {
    await resetPasswordWithToken(token, password, { ip });
    return { success: "ตั้งรหัสผ่านใหม่เรียบร้อยแล้ว" };
  } catch (error) {
    const message = error instanceof Error && error.message.startsWith("รหัสผ่าน")
      ? error.message
      : "ลิงก์ไม่ถูกต้อง ถูกใช้แล้ว หรือหมดอายุ";
    return { error: message };
  }
}
