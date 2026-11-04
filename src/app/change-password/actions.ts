"use server";

import { headers } from "next/headers";
import { redirect } from "next/navigation";

import { requirePasswordChangeUser } from "@/lib/auth/rbac";
import { clearSessionCookie } from "@/lib/auth/session";
import { clientIp } from "@/lib/services/audit";
import {
  ForcedPasswordChangeError,
  forcedPasswordChangeService,
} from "@/lib/services/forced-password-change";

export interface ChangePasswordState {
  error?: string;
}

export async function changePasswordAction(
  _previous: ChangePasswordState,
  formData: FormData,
): Promise<ChangePasswordState> {
  const user = await requirePasswordChangeUser();
  const newPassword = String(formData.get("newPassword") ?? "");
  const confirmPassword = String(formData.get("confirmPassword") ?? "");

  if (newPassword !== confirmPassword) return { error: "รหัสผ่านใหม่ทั้งสองช่องไม่ตรงกัน" };

  try {
    await forcedPasswordChangeService.change({
      userId: user.userId,
      sessionEpoch: user.epoch,
      newPassword,
      ip: clientIp(await headers()),
    });
  } catch (error) {
    if (error instanceof ForcedPasswordChangeError) return { error: error.message };
    throw error;
  }

  await clearSessionCookie();
  redirect("/login?password-changed=1");
}
