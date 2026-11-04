import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { validatePasswordStrength } from "@/lib/auth/password";
import {
  AdminTemporaryPasswordError,
  createAdminTemporaryPasswordService,
  generateTemporaryPassword,
  type AdminTemporaryPasswordStore,
  type TemporaryPasswordActor,
  type TemporaryPasswordTarget,
} from "@/lib/services/admin-temporary-password";

describe("admin-assisted temporary password schema", () => {
  it("adds one default-false forced-change flag through additive migration 0016", () => {
    const schema = readFileSync("src/lib/db/schema.ts", "utf8");
    const migrationPath = "drizzle/0016_admin_temporary_password.sql";

    expect(schema).toContain('mustChangePassword: boolean("must_change_password").notNull().default(false)');
    expect(existsSync(migrationPath)).toBe(true);

    const migration = readFileSync(migrationPath, "utf8");
    expect(migration).toMatch(
      /ALTER TABLE `users` ADD `must_change_password` boolean DEFAULT false NOT NULL/i,
    );
    expect(migration).not.toMatch(/\b(DROP|TRUNCATE|DELETE|RENAME)\b/i);
  });

  it("introduces one focused issuance service and typed audit action", () => {
    expect(existsSync("src/lib/services/admin-temporary-password.ts")).toBe(true);
    expect(readFileSync("src/lib/services/audit.ts", "utf8")).toContain(
      '"USER_TEMP_PASSWORD_ISSUED"',
    );
  });

  it("adds a dedicated server-enforced forced-change route and guard", () => {
    expect(existsSync("src/app/change-password/page.tsx")).toBe(true);
    expect(existsSync("src/app/change-password/actions.ts")).toBe(true);
    expect(existsSync("src/lib/services/forced-password-change.ts")).toBe(true);

    const rbac = readFileSync("src/lib/auth/rbac.ts", "utf8");
    const login = readFileSync("src/app/login/actions.ts", "utf8");
    const middleware = readFileSync("src/middleware.ts", "utf8");
    expect(rbac).toContain("requirePasswordChangeUser");
    expect(rbac).toContain('redirect("/change-password")');
    expect(login).toContain("mustChangePassword");
    expect(login).toContain('redirect(user.mustChangePassword ? "/change-password" : "/dashboard")');
    expect(middleware).toContain('"/change-password"');
  });
});

function actor(overrides: Partial<TemporaryPasswordActor> = {}): TemporaryPasswordActor {
  return {
    id: "actor-1",
    email: "admin@example.test",
    role: "SUPER_ADMIN",
    facilityId: null,
    isActive: true,
    ...overrides,
  };
}

function target(overrides: Partial<TemporaryPasswordTarget> = {}): TemporaryPasswordTarget {
  return {
    id: "user-1",
    email: "user@example.test",
    role: "USER",
    facilityId: "facility-a",
    isActive: true,
    sessionEpoch: 7,
    ...overrides,
  };
}

function fakeStore(input: {
  actor?: TemporaryPasswordActor | null;
  target?: TemporaryPasswordTarget | null;
}) {
  const updates: Array<{ passwordHash: string; mustChangePassword: boolean; sessionEpoch: number }> = [];
  const audits: Array<{ action: string; metadata: Record<string, unknown> }> = [];
  const store: AdminTemporaryPasswordStore = {
    async withTransaction(_actorUserId, _targetUserId, work) {
      return work({
        actor: input.actor ?? null,
        target: input.target ?? null,
        async updateCredential(update) {
          updates.push(update);
        },
        async writeAudit(entry) {
          audits.push(entry);
        },
      });
    },
  };
  return { store, updates, audits };
}

describe("admin-assisted temporary password service", () => {
  it("generates distinct cryptographically random credentials that satisfy password policy", () => {
    const generated = Array.from({ length: 32 }, () => generateTemporaryPassword());
    expect(new Set(generated)).toHaveLength(generated.length);
    for (const password of generated) {
      expect(password).toHaveLength(20);
      expect(validatePasswordStrength(password)).toBeNull();
      expect(password).toMatch(/[A-Z]/);
      expect(password).toMatch(/[a-z]/);
      expect(password).toMatch(/[0-9]/);
    }
  });

  it("replaces the admin-chosen reset path with a one-time issuance action", () => {
    const source = readFileSync("src/app/(app)/admin/actions.ts", "utf8");
    expect(source).toContain("export async function issueTemporaryPasswordAction");
    expect(source).toContain("temporaryPassword?: string");
    expect(source).toContain("adminTemporaryPasswordService.issue");

    const updateStart = source.indexOf("export async function updateUserAction");
    const updateEnd = source.indexOf("export async function deleteUserAction", updateStart);
    const updateAction = source.slice(updateStart, updateEnd);
    expect(updateAction).not.toContain('formData.get("password")');
    expect(updateAction).not.toContain("USER_PASSWORD_RESET");
  });

  it("atomically rotates hash, flag, epoch and secret-free audit for an authorized super admin", async () => {
    const state = fakeStore({ actor: actor(), target: target() });
    const invalidated: string[] = [];
    const service = createAdminTemporaryPasswordService(state.store, {
      generate: () => "SecureTempPassword9",
      hash: async (plain) => `hash:${plain}`,
      forgetSession: (userId) => invalidated.push(userId),
    });

    const result = await service.issue({
      actorUserId: "actor-1",
      targetUserId: "user-1",
      ip: "127.0.0.1",
    });

    expect(result).toEqual({ temporaryPassword: "SecureTempPassword9" });
    expect(state.updates).toEqual([
      {
        passwordHash: "hash:SecureTempPassword9",
        mustChangePassword: true,
        sessionEpoch: 8,
      },
    ]);
    expect(state.audits).toHaveLength(1);
    expect(state.audits[0]?.action).toBe("USER_TEMP_PASSWORD_ISSUED");
    expect(JSON.stringify(state.audits[0])).not.toContain("SecureTempPassword9");
    expect(JSON.stringify(state.audits[0])).not.toContain("hash:");
    expect(invalidated).toEqual(["user-1"]);
  });

  it("allows a facility admin only for an ordinary user in the same facility", async () => {
    const allowed = fakeStore({
      actor: actor({ role: "FACILITY_ADMIN", facilityId: "facility-a" }),
      target: target({ facilityId: "facility-a" }),
    });
    await expect(
      createAdminTemporaryPasswordService(allowed.store, {
        generate: () => "SecureTempPassword9",
        hash: async () => "hash",
        forgetSession: () => undefined,
      }).issue({ actorUserId: "actor-1", targetUserId: "user-1" }),
    ).resolves.toMatchObject({ temporaryPassword: "SecureTempPassword9" });

    for (const deniedTarget of [
      target({ facilityId: "facility-b" }),
      target({ role: "ADMIN", facilityId: null }),
      target({ role: "SUPER_ADMIN", facilityId: null }),
    ]) {
      const denied = fakeStore({
        actor: actor({ role: "FACILITY_ADMIN", facilityId: "facility-a" }),
        target: deniedTarget,
      });
      await expect(
        createAdminTemporaryPasswordService(denied.store).issue({
          actorUserId: "actor-1",
          targetUserId: "user-1",
        }),
      ).rejects.toBeInstanceOf(AdminTemporaryPasswordError);
      expect(denied.updates).toHaveLength(0);
      expect(denied.audits).toHaveLength(0);
    }
  });

  it("fails closed for inactive, unauthorized, missing and self-target actors", async () => {
    const cases = [
      { actor: actor({ isActive: false }), target: target() },
      { actor: actor({ role: "ADMIN" }), target: target() },
      { actor: actor({ role: "USER", facilityId: "facility-a" }), target: target() },
      { actor: null, target: target() },
      { actor: actor(), target: null },
      { actor: actor({ id: "user-1" }), target: target({ id: "user-1" }) },
    ];

    for (const current of cases) {
      const state = fakeStore(current);
      await expect(
        createAdminTemporaryPasswordService(state.store).issue({
          actorUserId: current.actor?.id ?? "missing",
          targetUserId: "user-1",
        }),
      ).rejects.toBeInstanceOf(AdminTemporaryPasswordError);
      expect(state.updates).toHaveLength(0);
      expect(state.audits).toHaveLength(0);
    }
  });
});
