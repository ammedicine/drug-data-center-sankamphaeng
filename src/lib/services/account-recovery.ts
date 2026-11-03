import { and, eq, gt, isNull, or } from "drizzle-orm";

import {
  accountTokenHash,
  createAccountToken,
  type AccountTokenPurpose,
} from "@/lib/auth/account-token";
import { normalizeAccountEmail } from "@/lib/auth/email";
import { hashPassword, validatePasswordStrength } from "@/lib/auth/password";
import { db } from "@/lib/db";
import { accountTokens, auditLogs, users } from "@/lib/db/schema";
import { newId } from "@/lib/ids";

import {
  deliverAccountAction,
  developmentAccountActionResult,
  type AccountActionRequestResult,
} from "./account-email";

const EMAIL_VERIFY_TTL_MS = 24 * 60 * 60_000;
const PASSWORD_RESET_TTL_MS = 60 * 60_000;
export const GENERIC_ACCOUNT_ACTION_RESPONSE =
  "หากพบบัญชีที่มีสิทธิ์ ระบบได้ส่งลิงก์ดำเนินการแล้ว";

export type AccountTokenErrorCode =
  | "INVALID_TOKEN"
  | "WRONG_PURPOSE"
  | "USED_TOKEN"
  | "EXPIRED_TOKEN"
  | "INELIGIBLE_ACCOUNT";

export class AccountTokenError extends Error {
  constructor(public readonly code: AccountTokenErrorCode) {
    super(code);
    this.name = "AccountTokenError";
  }
}

async function findToken(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  rawToken: string,
  expectedPurpose: AccountTokenPurpose,
  now: Date,
) {
  const [token] = await tx
    .select({
      id: accountTokens.id,
      userId: accountTokens.userId,
      purpose: accountTokens.purpose,
      usedAt: accountTokens.usedAt,
      expiresAt: accountTokens.expiresAt,
    })
    .from(accountTokens)
    .where(eq(accountTokens.tokenHash, accountTokenHash(rawToken)))
    .limit(1);
  if (!token) throw new AccountTokenError("INVALID_TOKEN");
  if (token.purpose !== expectedPurpose) throw new AccountTokenError("WRONG_PURPOSE");
  if (token.usedAt) throw new AccountTokenError("USED_TOKEN");
  if (token.expiresAt.getTime() <= now.getTime()) throw new AccountTokenError("EXPIRED_TOKEN");
  return token;
}

export async function issueAccountToken(input: {
  userId: string;
  purpose: AccountTokenPurpose;
  ttlMs?: number;
  now?: Date;
  ip?: string | null;
}): Promise<{ rawToken: string; expiresAt: Date }> {
  const now = input.now ?? new Date();
  const ttlMs =
    input.ttlMs ??
    (input.purpose === "EMAIL_VERIFY" ? EMAIL_VERIFY_TTL_MS : PASSWORD_RESET_TTL_MS);
  const expiresAt = new Date(now.getTime() + ttlMs);
  const created = createAccountToken();

  await db.transaction(async (tx) => {
    const [user] = await tx
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, input.userId))
      .limit(1)
      .for("update");
    if (!user) throw new AccountTokenError("INELIGIBLE_ACCOUNT");
    // Same-user + same-purpose replacement only. Expired rows may remain unused.
    await tx
      .update(accountTokens)
      .set({ usedAt: now })
      .where(
        and(
          eq(accountTokens.userId, input.userId),
          eq(accountTokens.purpose, input.purpose),
          isNull(accountTokens.usedAt),
          gt(accountTokens.expiresAt, now),
        ),
      );
    await tx.insert(accountTokens).values({
      id: newId(),
      userId: input.userId,
      purpose: input.purpose,
      tokenHash: created.tokenHash,
      expiresAt,
    });
    await tx.insert(auditLogs).values({
      actorType: "SYSTEM",
      actorId: input.userId,
      action:
        input.purpose === "EMAIL_VERIFY"
          ? "USER_EMAIL_VERIFICATION_REQUESTED"
          : "USER_PASSWORD_RECOVERY_REQUESTED",
      resource: "account_token",
      resourceId: input.userId,
      ip: input.ip ?? null,
      metadata: { purpose: input.purpose, expires_at: expiresAt.toISOString() },
    });
  });

  return { rawToken: created.rawToken, expiresAt };
}

export async function verifyEmailToken(
  rawToken: string,
  input: { now?: Date; ip?: string | null } = {},
): Promise<void> {
  const now = input.now ?? new Date();
  await db.transaction(async (tx) => {
    const token = await findToken(tx, rawToken, "EMAIL_VERIFY", now);
    await tx.update(users).set({ emailVerifiedAt: now }).where(eq(users.id, token.userId));
    const [result] = await tx
      .update(accountTokens)
      .set({ usedAt: now })
      .where(
        and(
          eq(accountTokens.id, token.id),
          isNull(accountTokens.usedAt),
          gt(accountTokens.expiresAt, now),
        ),
      );
    if (result.affectedRows !== 1) throw new AccountTokenError("USED_TOKEN");
    await tx.insert(auditLogs).values({
      actorType: "USER",
      actorId: token.userId,
      action: "USER_EMAIL_VERIFIED",
      resource: "user",
      resourceId: token.userId,
      ip: input.ip ?? null,
    });
  });
}

export async function resetPasswordWithToken(
  rawToken: string,
  newPassword: string,
  input: { now?: Date; ip?: string | null } = {},
): Promise<void> {
  const weak = validatePasswordStrength(newPassword);
  if (weak) throw new Error(weak);
  const passwordHash = await hashPassword(newPassword);
  const now = input.now ?? new Date();

  await db.transaction(async (tx) => {
    const token = await findToken(tx, rawToken, "PASSWORD_RESET", now);
    const [user] = await tx
      .select({ id: users.id, isActive: users.isActive, emailVerifiedAt: users.emailVerifiedAt })
      .from(users)
      .where(eq(users.id, token.userId))
      .limit(1);
    if (!user?.isActive || !user.emailVerifiedAt) {
      throw new AccountTokenError("INELIGIBLE_ACCOUNT");
    }
    await tx
      .update(users)
      .set({ passwordHash, sessionEpoch: Date.now() % 1_000_000 })
      .where(eq(users.id, token.userId));
    const [result] = await tx
      .update(accountTokens)
      .set({ usedAt: now })
      .where(
        and(
          eq(accountTokens.id, token.id),
          isNull(accountTokens.usedAt),
          gt(accountTokens.expiresAt, now),
        ),
      );
    if (result.affectedRows !== 1) throw new AccountTokenError("USED_TOKEN");
    await tx
      .update(accountTokens)
      .set({ usedAt: now })
      .where(
        and(
          eq(accountTokens.userId, token.userId),
          eq(accountTokens.purpose, "PASSWORD_RESET"),
          isNull(accountTokens.usedAt),
          gt(accountTokens.expiresAt, now),
        ),
      );
    await tx.insert(auditLogs).values({
      actorType: "USER",
      actorId: token.userId,
      action: "USER_PASSWORD_RECOVERY_COMPLETE",
      resource: "user",
      resourceId: token.userId,
      ip: input.ip ?? null,
    });
  });
}

export async function requestEmailVerification(
  emailValue: string,
  ip?: string | null,
): Promise<AccountActionRequestResult> {
  const email = normalizeAccountEmail(emailValue);
  const [user] = await db
    .select({ id: users.id, email: users.email, emailVerifiedAt: users.emailVerifiedAt })
    .from(users)
    .where(eq(users.email, email))
    .limit(1);
  if (!user || user.emailVerifiedAt) return {};
  const token = await issueAccountToken({ userId: user.id, purpose: "EMAIL_VERIFY", ip });
  const delivery = await deliverAccountAction({
    email: user.email,
    purpose: "EMAIL_VERIFY",
    rawToken: token.rawToken,
  });
  return developmentAccountActionResult(delivery);
}

export async function requestPasswordReset(identifierValue: string, ip?: string | null): Promise<void> {
  const identifier = identifierValue.trim().toLowerCase();
  if (!identifier) return;
  const [user] = await db
    .select({
      id: users.id,
      email: users.email,
      isActive: users.isActive,
      emailVerifiedAt: users.emailVerifiedAt,
    })
    .from(users)
    .where(or(eq(users.email, identifier), eq(users.username, identifier)))
    .limit(1);
  if (!user?.isActive || !user.emailVerifiedAt) return;
  const token = await issueAccountToken({ userId: user.id, purpose: "PASSWORD_RESET", ip });
  await deliverAccountAction({ email: user.email, purpose: "PASSWORD_RESET", rawToken: token.rawToken });
}
