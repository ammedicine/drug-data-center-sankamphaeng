import { randomInt } from "node:crypto";

import { and, eq } from "drizzle-orm";

import { hashPassword, validatePasswordStrength } from "@/lib/auth/password";
import { forgetSessionCache } from "@/lib/auth/session-guard";
import { db } from "@/lib/db";
import { auditLogs, users } from "@/lib/db/schema";

export interface TemporaryPasswordActor {
  id: string;
  email: string;
  role: string;
  facilityId: string | null;
  isActive: boolean;
}

export interface TemporaryPasswordTarget {
  id: string;
  email: string;
  role: string;
  facilityId: string | null;
  isActive: boolean;
  sessionEpoch: number;
}

export interface TemporaryPasswordAuditEntry {
  action: "USER_TEMP_PASSWORD_ISSUED";
  metadata: Record<string, unknown>;
}

export interface LockedAdminTemporaryPassword {
  actor: TemporaryPasswordActor | null;
  target: TemporaryPasswordTarget | null;
  updateCredential(update: {
    passwordHash: string;
    mustChangePassword: boolean;
    sessionEpoch: number;
  }): Promise<void>;
  writeAudit(entry: TemporaryPasswordAuditEntry): Promise<void>;
}

export interface AdminTemporaryPasswordStore {
  withTransaction<T>(
    actorUserId: string,
    targetUserId: string,
    work: (locked: LockedAdminTemporaryPassword) => Promise<T>,
  ): Promise<T>;
}

export class AdminTemporaryPasswordError extends Error {
  constructor(
    readonly code: "FORBIDDEN" | "NOT_FOUND" | "SELF_TARGET" | "CONFLICT",
    message: string,
  ) {
    super(message);
    this.name = "AdminTemporaryPasswordError";
  }
}

const UPPER = "ABCDEFGHJKLMNPQRSTUVWXYZ";
const LOWER = "abcdefghijkmnopqrstuvwxyz";
const DIGITS = "23456789";
const ALL = `${UPPER}${LOWER}${DIGITS}`;

function pick(alphabet: string): string {
  return alphabet[randomInt(alphabet.length)]!;
}

/** Generates 20 characters without ambiguous punctuation or static account-derived values. */
export function generateTemporaryPassword(): string {
  const chars = [pick(UPPER), pick(LOWER), pick(DIGITS)];
  while (chars.length < 20) chars.push(pick(ALL));
  for (let index = chars.length - 1; index > 0; index -= 1) {
    const swap = randomInt(index + 1);
    [chars[index], chars[swap]] = [chars[swap]!, chars[index]!];
  }
  const password = chars.join("");
  if (validatePasswordStrength(password)) throw new Error("temporary password policy mismatch");
  return password;
}

function affectedRows(result: unknown): number {
  return Number((result as [{ affectedRows?: number }])[0]?.affectedRows ?? 0);
}

const drizzleStore: AdminTemporaryPasswordStore = {
  async withTransaction(actorUserId, targetUserId, work) {
    return db.transaction(async (tx) => {
      const [actor] = await tx
        .select({
          id: users.id,
          email: users.email,
          role: users.role,
          facilityId: users.facilityId,
          isActive: users.isActive,
        })
        .from(users)
        .where(eq(users.id, actorUserId))
        .limit(1)
        .for("update");

      const [target] = await tx
        .select({
          id: users.id,
          email: users.email,
          role: users.role,
          facilityId: users.facilityId,
          isActive: users.isActive,
          sessionEpoch: users.sessionEpoch,
        })
        .from(users)
        .where(eq(users.id, targetUserId))
        .limit(1)
        .for("update");

      return work({
        actor: actor ?? null,
        target: target ?? null,
        async updateCredential(update) {
          if (!target) throw new AdminTemporaryPasswordError("NOT_FOUND", "ไม่พบผู้ใช้");
          const result = await tx
            .update(users)
            .set(update)
            .where(and(eq(users.id, target.id), eq(users.sessionEpoch, target.sessionEpoch)));
          if (affectedRows(result) !== 1) {
            throw new AdminTemporaryPasswordError(
              "CONFLICT",
              "ข้อมูลผู้ใช้เปลี่ยนแปลงระหว่างดำเนินการ กรุณาลองใหม่",
            );
          }
        },
        async writeAudit(entry) {
          await tx.insert(auditLogs).values({
            actorType: "USER",
            actorId: actor?.id ?? actorUserId,
            actorLabel: actor?.email ?? null,
            action: entry.action,
            resource: "user",
            resourceId: targetUserId,
            facilityId: target?.facilityId ?? null,
            ip: inputIp(entry.metadata),
            metadata: withoutIp(entry.metadata),
          });
        },
      });
    });
  },
};

function inputIp(metadata: Record<string, unknown>): string | null {
  return typeof metadata.ip === "string" ? metadata.ip : null;
}

function withoutIp(metadata: Record<string, unknown>): Record<string, unknown> {
  const safe = { ...metadata };
  delete safe.ip;
  return safe;
}

function assertAuthorized(
  actor: TemporaryPasswordActor | null,
  target: TemporaryPasswordTarget | null,
): asserts actor is TemporaryPasswordActor {
  if (!actor?.isActive || !["SUPER_ADMIN", "FACILITY_ADMIN"].includes(actor.role)) {
    throw new AdminTemporaryPasswordError("FORBIDDEN", "ไม่มีสิทธิ์ออกรหัสผ่านชั่วคราว");
  }
  if (!target) throw new AdminTemporaryPasswordError("NOT_FOUND", "ไม่พบผู้ใช้");
  if (actor.id === target.id) {
    throw new AdminTemporaryPasswordError("SELF_TARGET", "ไม่สามารถออกรหัสผ่านชั่วคราวให้บัญชีตนเองได้");
  }
  if (
    actor.role === "FACILITY_ADMIN" &&
    (target.facilityId !== actor.facilityId ||
      target.role === "SUPER_ADMIN" ||
      target.role === "ADMIN")
  ) {
    throw new AdminTemporaryPasswordError("FORBIDDEN", "ไม่มีสิทธิ์จัดการผู้ใช้รายนี้");
  }
}

interface AdminTemporaryPasswordDependencies {
  generate: () => string;
  hash: (plain: string) => Promise<string>;
  forgetSession: (userId: string) => void;
}

const defaultDependencies: AdminTemporaryPasswordDependencies = {
  generate: generateTemporaryPassword,
  hash: hashPassword,
  forgetSession: forgetSessionCache,
};

export function createAdminTemporaryPasswordService(
  store: AdminTemporaryPasswordStore = drizzleStore,
  dependencies: AdminTemporaryPasswordDependencies = defaultDependencies,
) {
  return {
    async issue(input: { actorUserId: string; targetUserId: string; ip?: string | null }) {
      const temporaryPassword = dependencies.generate();
      const targetId = await store.withTransaction(
        input.actorUserId,
        input.targetUserId,
        async (locked) => {
          assertAuthorized(locked.actor, locked.target);
          const current = locked.target!;
          const passwordHash = await dependencies.hash(temporaryPassword);
          const nextEpoch = current.sessionEpoch + 1;

          await locked.updateCredential({
            passwordHash,
            mustChangePassword: true,
            sessionEpoch: nextEpoch,
          });
          await locked.writeAudit({
            action: "USER_TEMP_PASSWORD_ISSUED",
            metadata: {
              targetRole: current.role,
              forcedChange: true,
              previousSessionEpoch: current.sessionEpoch,
              nextSessionEpoch: nextEpoch,
              ip: input.ip ?? null,
            },
          });
          return current.id;
        },
      );

      dependencies.forgetSession(targetId);
      return { temporaryPassword };
    },
  };
}

export const adminTemporaryPasswordService = createAdminTemporaryPasswordService();
