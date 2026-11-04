import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  ForcedPasswordChangeError,
  createForcedPasswordChangeService,
  type ForcedPasswordChangeStore,
  type ForcedPasswordChangeUser,
} from "@/lib/services/forced-password-change";
import { ForbiddenError, PasswordChangeRequiredError } from "@/lib/auth/rbac";

function user(overrides: Partial<ForcedPasswordChangeUser> = {}): ForcedPasswordChangeUser {
  return {
    id: "user-1",
    sessionEpoch: 9,
    mustChangePassword: true,
    ...overrides,
  };
}

function fakeStore(current: ForcedPasswordChangeUser | null) {
  const updates: Array<{
    passwordHash: string;
    mustChangePassword: boolean;
    sessionEpoch: number;
  }> = [];
  const audits: Array<{ action: string; metadata: Record<string, unknown> }> = [];
  const store: ForcedPasswordChangeStore = {
    async withTransaction(_userId, work) {
      return work({
        user: current,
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

describe("forced permanent password change", () => {
  it("maps forced-change API refusals to the existing HTTP 403 handling", () => {
    expect(new PasswordChangeRequiredError()).toBeInstanceOf(ForbiddenError);
  });

  it("atomically replaces the temporary credential, clears the flag and rotates epoch", async () => {
    const state = fakeStore(user());
    const invalidated: string[] = [];
    const service = createForcedPasswordChangeService(state.store, {
      hash: async (plain) => `hash:${plain}`,
      forgetSession: (userId) => invalidated.push(userId),
    });

    await expect(
      service.change({
        userId: "user-1",
        sessionEpoch: 9,
        newPassword: "PermanentPassword42",
      }),
    ).resolves.toEqual({ sessionEpoch: 10 });
    expect(state.updates).toEqual([
      {
        passwordHash: "hash:PermanentPassword42",
        mustChangePassword: false,
        sessionEpoch: 10,
      },
    ]);
    expect(state.audits).toHaveLength(1);
    expect(state.audits[0]?.action).toBe("USER_PASSWORD_CHANGED");
    expect(JSON.stringify(state.audits[0])).not.toContain("PermanentPassword42");
    expect(JSON.stringify(state.audits[0])).not.toContain("hash:");
    expect(invalidated).toEqual(["user-1"]);
  });

  it("uses the dedicated authenticated guard and clean re-login after change", () => {
    const action = readFileSync("src/app/change-password/actions.ts", "utf8");
    const page = readFileSync("src/app/change-password/page.tsx", "utf8");
    expect(action).toContain("requirePasswordChangeUser");
    expect(action).toContain("forcedPasswordChangeService.change");
    expect(action).toContain("clearSessionCookie");
    expect(action).toContain('redirect("/login?password-changed=1")');
    expect(action).toContain('formData.get("confirmPassword")');
    expect(page).toContain("ChangePasswordForm");
    expect(page).toContain("requirePasswordChangeUser");
    expect(action).not.toContain('formData.get("currentPassword")');
    expect(action).not.toMatch(/localStorage|sessionStorage/);
  });

  it("rejects weak passwords before persistence", async () => {
    const state = fakeStore(user());
    await expect(
      createForcedPasswordChangeService(state.store).change({
        userId: "user-1",
        sessionEpoch: 9,
        newPassword: "short",
      }),
    ).rejects.toMatchObject({ code: "WEAK_PASSWORD" });
    expect(state.updates).toHaveLength(0);
    expect(state.audits).toHaveLength(0);
  });

  it("fails closed for missing users, stale sessions and users without the flag", async () => {
    for (const [current, epoch] of [
      [null, 9],
      [user({ sessionEpoch: 10 }), 9],
      [user({ mustChangePassword: false }), 9],
    ] as const) {
      const state = fakeStore(current);
      await expect(
        createForcedPasswordChangeService(state.store).change({
          userId: "user-1",
          sessionEpoch: epoch,
          newPassword: "PermanentPassword42",
        }),
      ).rejects.toBeInstanceOf(ForcedPasswordChangeError);
      expect(state.updates).toHaveLength(0);
      expect(state.audits).toHaveLength(0);
    }
  });
});
