import { randomSecret, sha256 } from "@/lib/ids";

export const ACCOUNT_TOKEN_PURPOSES = ["EMAIL_VERIFY", "PASSWORD_RESET"] as const;
export type AccountTokenPurpose = (typeof ACCOUNT_TOKEN_PURPOSES)[number];

export function accountTokenHash(rawToken: string): string {
  return sha256(rawToken);
}

export function createAccountToken(): { rawToken: string; tokenHash: string } {
  const rawToken = randomSecret(32);
  return { rawToken, tokenHash: accountTokenHash(rawToken) };
}

export type AccountTokenAssessment = "ELIGIBLE" | "WRONG_PURPOSE" | "USED" | "EXPIRED";

/** `usedAt` is the terminal marker for either consumption or same-purpose supersession. */
export function assessAccountToken(
  token: { purpose: AccountTokenPurpose; usedAt: Date | null; expiresAt: Date },
  expectedPurpose: AccountTokenPurpose,
  now = new Date(),
): AccountTokenAssessment {
  if (token.purpose !== expectedPurpose) return "WRONG_PURPOSE";
  if (token.usedAt) return "USED";
  if (token.expiresAt.getTime() <= now.getTime()) return "EXPIRED";
  return "ELIGIBLE";
}
