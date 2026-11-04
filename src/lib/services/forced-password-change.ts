import { and, eq } from "drizzle-orm";

import { hashPassword, validatePasswordStrength } from "@/lib/auth/password";
import { forgetSessionCache } from "@/lib/auth/session-guard";
import { db } from "@/lib/db";
import { auditLogs, users } from "@/lib/db/schema";

export interface ForcedPasswordChangeUser {
  id: string;
  sessionEpoch: number;
  mustChangePassword: boolean;
}

export interface ForcedPasswordChangeStore {
  withTransaction<T>(
    userId: string,
    work: (locked: {
      user: ForcedPasswordChangeUser | null;
      updateCredential(update: {
        passwordHash: string;
        mustChangePassword: boolean;
        sessionEpoch: number;
      }): Promise<void>;
      writeAudit(entry: {
        action: "USER_PASSWORD_CHANGED";
        metadata: Record<string, unknown>;
        ip?: string | null;
      }): Promise<void>;
    }) => Promise<T>,
  ): Promise<T>;
}

export class ForcedPasswordChangeError extends Error {
  constructor(
    readonly code: "NOT_FOUND" | "SESSION_STALE" | "NOT_REQUIRED" | "WEAK_PASSWORD" | "CONFLICT",
    message: string,
  ) {
    super(message);
    this.name = "ForcedPasswordChangeError";
  }
}

function affectedRows(result: unknown): number {
  return Number((result as [{ affectedRows?: number }])[0]?.affectedRows ?? 0);
}

const drizzleStore: ForcedPasswordChangeStore = {
  async withTransaction(userId, work) {
    return db.transaction(async (tx) => {
      const [user] = await tx
        .select({
          id: users.id,
          sessionEpoch: users.sessionEpoch,
          mustChangePassword: users.mustChangePassword,
        })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1)
        .for("update");

      return work({
        user: user ?? null,
        async updateCredential(update) {
          if (!user) throw new ForcedPasswordChangeError("NOT_FOUND", "ไม่พบผู้ใช้");
          const result = await tx
            .update(users)
            .set(update)
            .where(and(eq(users.id, user.id), eq(users.sessionEpoch, user.sessionEpoch)));
          if (affectedRows(result) !== 1) {
            throw new ForcedPasswordChangeError(
              "CONFLICT",
              "ข้อมูลบัญชีเปลี่ยนแปลงระหว่างดำเนินการ กรุณาเข้าสู่ระบบใหม่",
            );
          }
        },
        async writeAudit(entry) {
          await tx.insert(auditLogs).values({
            actorType: "USER",
            actorId: userId,
            action: entry.action,
            resource: "user",
            resourceId: userId,
            ip: entry.ip ?? null,
            metadata: entry.metadata,
          });
        },
      });
    });
  },
};

interface ForcedPasswordChangeDependencies {
  hash: (plain: string) => Promise<string>;
  forgetSession: (userId: string) => void;
}

const defaultDependencies: ForcedPasswordChangeDependencies = {
  hash: hashPassword,
  forgetSession: forgetSessionCache,
};

export function createForcedPasswordChangeService(
  store: ForcedPasswordChangeStore = drizzleStore,
  dependencies: ForcedPasswordChangeDependencies = defaultDependencies,
) {
  return {
    async change(input: {
      userId: string;
      sessionEpoch: number;
      newPassword: string;
      ip?: string | null;
    }) {
      const weak = validatePasswordStrength(input.newPassword);
      if (weak) throw new ForcedPasswordChangeError("WEAK_PASSWORD", weak);

      const nextEpoch = await store.withTransaction(input.userId, async (locked) => {
        if (!locked.user) throw new ForcedPasswordChangeError("NOT_FOUND", "ไม่พบผู้ใช้");
        if (locked.user.sessionEpoch !== input.sessionEpoch) {
          throw new ForcedPasswordChangeError("SESSION_STALE", "เซสชันหมดอายุ กรุณาเข้าสู่ระบบใหม่");
        }
        if (!locked.user.mustChangePassword) {
          throw new ForcedPasswordChangeError("NOT_REQUIRED", "บัญชีนี้ไม่อยู่ระหว่างบังคับเปลี่ยนรหัสผ่าน");
        }

        const passwordHash = await dependencies.hash(input.newPassword);
        const epoch = locked.user.sessionEpoch + 1;
        await locked.updateCredential({
          passwordHash,
          mustChangePassword: false,
          sessionEpoch: epoch,
        });
        await locked.writeAudit({
          action: "USER_PASSWORD_CHANGED",
          ip: input.ip ?? null,
          metadata: {
            forcedChangeCompleted: true,
            previousSessionEpoch: locked.user.sessionEpoch,
            nextSessionEpoch: epoch,
          },
        });
        return epoch;
      });

      dependencies.forgetSession(input.userId);
      return { sessionEpoch: nextEpoch };
    },
  };
}

export const forcedPasswordChangeService = createForcedPasswordChangeService();
