import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("admin-assisted recovery UI", () => {
  it("shows a separate forced-change status and passes it from the server query", () => {
    const service = readFileSync("src/lib/services/facilities.ts", "utf8");
    const page = readFileSync("src/app/(app)/admin/users/page.tsx", "utf8");
    const manager = readFileSync("src/app/(app)/admin/users/user-manager.tsx", "utf8");
    expect(service).toContain("mustChangePassword: users.mustChangePassword");
    expect(page).toContain("mustChangePassword: row.mustChangePassword");
    expect(manager).toContain("mustChangePassword: boolean");
    expect(manager).toContain("รอเปลี่ยนรหัสผ่าน");
  });

  it("issues and displays the system-generated password only in transient component state", () => {
    const manager = readFileSync("src/app/(app)/admin/users/user-manager.tsx", "utf8");
    expect(manager).toContain("issueTemporaryPasswordAction");
    expect(manager).toContain("ออกรหัสผ่านชั่วคราว");
    expect(manager).toContain("รหัสนี้จะแสดงเพียงครั้งเดียว");
    expect(manager).toContain("navigator.clipboard.writeText");
    expect(manager).not.toMatch(/localStorage|sessionStorage/);
  });

  it("does not let an administrator choose another user's password", () => {
    const manager = readFileSync("src/app/(app)/admin/users/user-manager.tsx", "utf8");
    const editStart = manager.indexOf("function EditUserModal");
    const editEnd = manager.indexOf("function DeleteUserModal", editStart);
    expect(manager.slice(editStart, editEnd)).not.toContain('name="password"');
  });

  it("makes contact-admin recovery primary without deleting the email recovery implementation", () => {
    const page = readFileSync("src/app/forgot-password/page.tsx", "utf8");
    expect(page).toContain("หากลืมรหัสผ่าน กรุณาติดต่อผู้ดูแลระบบเพื่อขอรหัสผ่านชั่วคราว");
    expect(page).not.toContain("<ForgotPasswordForm");
    expect(existsSync("src/app/forgot-password/actions.ts")).toBe(true);
    expect(existsSync("src/app/reset-password/actions.ts")).toBe(true);
    expect(existsSync("src/lib/services/account-recovery.ts")).toBe(true);
  });
});
