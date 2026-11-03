const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Normalizes account email at every public entry point and rejects synthetic local identities. */
export function normalizeAccountEmail(value: string): string {
  const email = value.trim().toLowerCase();
  if (!email) throw new Error("กรุณากรอกอีเมล");
  if (email.length > 255 || !EMAIL_RE.test(email)) throw new Error("รูปแบบอีเมลไม่ถูกต้อง");
  const domain = email.slice(email.lastIndexOf("@") + 1);
  if (domain === "local" || domain.endsWith(".local")) {
    throw new Error("ต้องใช้อีเมลจริง ไม่สามารถใช้อีเมล .local ได้");
  }
  return email;
}

export function maskEmail(email: string): string {
  const [local = "", domain = ""] = email.split("@");
  const visible = local.slice(0, Math.min(2, local.length));
  return `${visible}${"*".repeat(Math.max(3, local.length - visible.length))}@${domain}`;
}
