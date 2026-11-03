"use server";

import { eq, or } from "drizzle-orm";
import { headers } from "next/headers";

import { hashPassword, validatePasswordStrength } from "@/lib/auth/password";
import { normalizeAccountEmail } from "@/lib/auth/email";
import {
  registrationFailure,
  safeRegistrationValues,
  type RegisterState,
} from "@/lib/auth/registration";
import { db } from "@/lib/db";
import { facilities, users } from "@/lib/db/schema";
import { newId } from "@/lib/ids";
import { REGISTER_RULE, rateLimit } from "@/lib/security/rate-limit";
import { clientIp, writeAudit } from "@/lib/services/audit";
import { requestEmailVerification } from "@/lib/services/account-recovery";

export type { RegisterState } from "@/lib/auth/registration";

const USERNAME_RE = /^[a-zA-Z0-9._-]{4,60}$/;

/**
 * Self-service registration (สมัครสมาชิก).
 *
 * The account is bound to a facility by its 5-digit รหัสสถานบริการ (the JHCIS
 * pcucode), which is what every downstream query scopes on.
 *
 * A new account is created INACTIVE on purpose: registration is open to anyone
 * who can reach the site, so letting it grant immediate access to a facility's
 * data would be the same as having no facility isolation at all. Only a
 * SUPER_ADMIN may approve it (in /admin/users) - the applicant picks the
 * facility code themselves, and verifying that claim is a central job.
 */
export async function registerAction(
  previous: RegisterState,
  formData: FormData,
): Promise<RegisterState> {
  const values = safeRegistrationValues(formData);
  const { fullName, position, username, email, facilityCode: pcucode, facilityName } = values;
  const password = String(formData.get("password") ?? "");
  const confirm = String(formData.get("confirmPassword") ?? "");
  const fail = (
    error: string,
    fieldErrors?: RegisterState["fieldErrors"],
  ): RegisterState => registrationFailure(previous, values, error, fieldErrors);

  const ip = clientIp(await headers());
  // Registration creates rows (and possibly a facility) without a login, so it
  // is the easiest endpoint to abuse.
  const limit = rateLimit(`register:${ip ?? "unknown"}`, REGISTER_RULE);
  if (!limit.allowed) {
    return fail("สมัครสมาชิกบ่อยเกินไป กรุณาลองใหม่ในภายหลัง");
  }

  if (!fullName) {
    return fail("กรุณากรอกชื่อ-นามสกุล", { fullName: "กรุณากรอกชื่อ-นามสกุล" });
  }
  if (!position) {
    return fail("กรุณากรอกตำแหน่ง", { position: "กรุณากรอกตำแหน่ง" });
  }
  let normalizedEmail: string;
  try {
    normalizedEmail = normalizeAccountEmail(email);
  } catch (error) {
    const message = error instanceof Error ? error.message : "รูปแบบอีเมลไม่ถูกต้อง";
    return fail(message, { email: message });
  }
  if (!USERNAME_RE.test(username)) {
    const message = "ชื่อผู้ใช้ต้องยาว 4-60 ตัว ใช้ได้เฉพาะ a-z 0-9 . _ -";
    return fail(message, { username: message });
  }
  const weak = validatePasswordStrength(password);
  if (weak) return fail(weak, { password: weak });
  if (password !== confirm) {
    const message = "รหัสผ่านทั้งสองช่องไม่ตรงกัน";
    return fail(message, { confirmPassword: message });
  }
  if (!/^\d{5}$/.test(pcucode)) {
    const message = "รหัสสถานบริการต้องเป็นตัวเลข 5 หลัก";
    return fail(message, { facilityCode: message });
  }
  if (!facilityName) {
    const message = "กรุณากรอกชื่อสถานบริการ";
    return fail(message, { facilityName: message });
  }

  const [existing] = await db
    .select({ id: users.id })
    .from(users)
    .where(or(eq(users.username, username), eq(users.email, normalizedEmail)))
    .limit(1);
  if (existing) return fail("ชื่อผู้ใช้หรืออีเมลนี้ถูกใช้แล้ว");

  // The facility is matched by pcucode. A new pcucode creates the facility
  // record so the first person from a รพ.สต. can register, but the account
  // still has to be approved before it can read anything.
  const [facility] = await db
    .select({ id: facilities.id, name: facilities.name, code: facilities.code })
    .from(facilities)
    .where(eq(facilities.jhcisPcucode, pcucode))
    .limit(1);

  let facilityId = facility?.id;
  if (!facilityId) {
    facilityId = newId();
    try {
      await db.insert(facilities).values({
        id: facilityId,
        code: `RPST-${pcucode}`,
        jhcisPcucode: pcucode,
        name: facilityName,
        province: "เชียงใหม่",
        district: "สันกำแพง",
      });
    } catch {
      return fail("ไม่สามารถสร้างสถานบริการได้ กรุณาตรวจสอบรหัสสถานบริการ");
    }
  }

  const userId = newId();
  try {
    await db.insert(users).values({
      id: userId,
      username,
      email: normalizedEmail,
      fullName,
      position,
      passwordHash: await hashPassword(password),
      role: "USER",
      facilityId,
      isActive: false,
    });
  } catch {
    return fail("ชื่อผู้ใช้หรืออีเมลนี้ถูกใช้แล้ว");
  }

  await writeAudit({
    actorType: "USER",
    actorId: userId,
    actorLabel: username,
    action: "USER_CREATE",
    resource: "user",
    resourceId: userId,
    facilityId,
    ip,
    metadata: { self_registered: true, pcucode, position },
  });

  let developmentVerificationUrl: string | undefined;
  try {
    const verification = await requestEmailVerification(normalizedEmail, ip);
    developmentVerificationUrl = verification.developmentActionUrl;
  } catch (error) {
    console.error("[registration] verification delivery unavailable", {
      userId,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  return {
    success: `บัญชี "${username}" ผูกกับสถานบริการ ${
      facility?.name ?? facilityName
    } (${pcucode})`,
    developmentVerificationUrl,
  };
}
