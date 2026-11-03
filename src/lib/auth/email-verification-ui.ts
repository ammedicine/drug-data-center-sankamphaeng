export type EmailVerificationFailure = "EXPIRED_TOKEN" | "INVALID_OR_USED";

export function emailVerificationErrorMessage(failure: EmailVerificationFailure): string {
  return failure === "EXPIRED_TOKEN"
    ? "ลิงก์ยืนยันอีเมลหมดอายุแล้ว"
    : "ลิงก์ยืนยันอีเมลไม่ถูกต้องหรือถูกใช้งานแล้ว";
}
