import { readFileSync } from "node:fs";

import bcrypt from "bcryptjs";
import dotenv from "dotenv";
import mysql from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const local = dotenv.parse(readFileSync(".env.local"));
const localUrl = new URL(local.DATABASE_URL);
if (!["127.0.0.1", "localhost"].includes(localUrl.hostname)) throw new Error("local DB required");
if (localUrl.pathname.slice(1) !== "sdc_fleet_central") throw new Error("local DB required");
process.env.DATABASE_URL = local.DATABASE_URL;
delete process.env.DATABASE_CA_FILE;

const ACTOR_ID = "temp_password_admin_test";
const TARGET_ID = "temp_password_user_test";
const OLD_PASSWORD = "OldPassword123";
const PERMANENT_PASSWORD = "PermanentPassword456";

let sql: mysql.Connection;
let temporaryPasswordService: typeof import("@/lib/services/admin-temporary-password").adminTemporaryPasswordService;
let forcedPasswordChangeService: typeof import("@/lib/services/forced-password-change").forcedPasswordChangeService;
let originalUsers: mysql.RowDataPacket[];
let temporaryPassword = "";

async function fixtureUser() {
  const [rows] = await sql.query<mysql.RowDataPacket[]>(
    "SELECT password_hash, must_change_password, session_epoch, is_active FROM users WHERE id=?",
    [TARGET_ID],
  );
  return rows[0];
}

describe.sequential("admin temporary password recovery against isolated local Central DB", () => {
  beforeAll(async () => {
    sql = await mysql.createConnection(local.DATABASE_URL);
    await sql.execute("DELETE FROM audit_logs WHERE actor_id IN (?, ?) OR resource_id IN (?, ?)", [
      ACTOR_ID,
      TARGET_ID,
      ACTOR_ID,
      TARGET_ID,
    ]);
    await sql.execute("DELETE FROM users WHERE id IN (?, ?)", [ACTOR_ID, TARGET_ID]);

    const [snapshot] = await sql.query<mysql.RowDataPacket[]>(
      "SELECT id, password_hash, must_change_password, session_epoch, is_active FROM users ORDER BY id",
    );
    originalUsers = snapshot.filter((user) => !String(user.id).includes("test"));

    await sql.execute(
      "INSERT INTO users (id, username, email, password_hash, full_name, role, is_active, approved_at, session_epoch, must_change_password) VALUES (?, ?, ?, ?, ?, 'SUPER_ADMIN', 1, NOW(), 7, 0)",
      [
        ACTOR_ID,
        "temp-password-admin-test",
        "temp-password-admin@example.test",
        await bcrypt.hash("AdminFixture123", 4),
        "Temporary Password Admin Fixture",
      ],
    );
    await sql.execute(
      "INSERT INTO users (id, username, email, password_hash, full_name, role, is_active, approved_at, session_epoch, must_change_password) VALUES (?, ?, ?, ?, ?, 'USER', 1, NOW(), 11, 0)",
      [
        TARGET_ID,
        "temp-password-user-test",
        "temp-password-user@example.test",
        await bcrypt.hash(OLD_PASSWORD, 4),
        "Temporary Password User Fixture",
      ],
    );

    ({ adminTemporaryPasswordService: temporaryPasswordService } = await import(
      "@/lib/services/admin-temporary-password"
    ));
    ({ forcedPasswordChangeService } = await import("@/lib/services/forced-password-change"));
  });

  afterAll(async () => {
    await sql.execute("DELETE FROM audit_logs WHERE actor_id IN (?, ?) OR resource_id IN (?, ?)", [
      ACTOR_ID,
      TARGET_ID,
      ACTOR_ID,
      TARGET_ID,
    ]);
    await sql.execute("DELETE FROM users WHERE id IN (?, ?)", [ACTOR_ID, TARGET_ID]);
    await sql.end();
  });

  it("atomically issues a temporary credential, forces replacement, and rotates the session epoch", async () => {
    const beforeIssue = await fixtureUser();
    expect(beforeIssue.must_change_password).toBe(0);
    expect(await bcrypt.compare(OLD_PASSWORD, beforeIssue.password_hash)).toBe(true);

    const result = await temporaryPasswordService.issue({
      actorUserId: ACTOR_ID,
      targetUserId: TARGET_ID,
      ip: "127.0.0.1",
    });
    temporaryPassword = result.temporaryPassword;

    const issued = await fixtureUser();
    expect(issued.must_change_password).toBe(1);
    expect(issued.session_epoch).toBe(12);
    expect(await bcrypt.compare(OLD_PASSWORD, issued.password_hash)).toBe(false);
    expect(await bcrypt.compare(temporaryPassword, issued.password_hash)).toBe(true);

    const [issueAudits] = await sql.query<mysql.RowDataPacket[]>(
      "SELECT action, metadata FROM audit_logs WHERE actor_id=? AND resource_id=? AND action='USER_TEMP_PASSWORD_ISSUED'",
      [ACTOR_ID, TARGET_ID],
    );
    expect(issueAudits).toHaveLength(1);
    expect(JSON.stringify(issueAudits)).not.toContain(temporaryPassword);
    expect(JSON.stringify(issueAudits)).not.toContain(issued.password_hash);

    await forcedPasswordChangeService.change({
      userId: TARGET_ID,
      sessionEpoch: issued.session_epoch,
      newPassword: PERMANENT_PASSWORD,
      ip: "127.0.0.1",
    });

    const changed = await fixtureUser();
    expect(changed.must_change_password).toBe(0);
    expect(changed.session_epoch).toBe(13);
    expect(await bcrypt.compare(temporaryPassword, changed.password_hash)).toBe(false);
    expect(await bcrypt.compare(PERMANENT_PASSWORD, changed.password_hash)).toBe(true);

    const [changeAudits] = await sql.query<mysql.RowDataPacket[]>(
      "SELECT action, metadata FROM audit_logs WHERE actor_id=? AND resource_id=? AND action='USER_PASSWORD_CHANGED'",
      [TARGET_ID, TARGET_ID],
    );
    expect(changeAudits).toHaveLength(1);
    expect(JSON.stringify(changeAudits)).not.toContain(temporaryPassword);
    expect(JSON.stringify(changeAudits)).not.toContain(PERMANENT_PASSWORD);
    expect(JSON.stringify(changeAudits)).not.toContain(changed.password_hash);
  });

  it("rejects reuse after the forced password change", async () => {
    await expect(
      forcedPasswordChangeService.change({
        userId: TARGET_ID,
        sessionEpoch: 13,
        newPassword: "AnotherPassword789",
      }),
    ).rejects.toMatchObject({ code: "NOT_REQUIRED" });
  });

  it("leaves every pre-existing local account byte-for-byte unchanged in protected fields", async () => {
    const [current] = await sql.query<mysql.RowDataPacket[]>(
      "SELECT id, password_hash, must_change_password, session_epoch, is_active FROM users WHERE id NOT IN (?, ?) ORDER BY id",
      [ACTOR_ID, TARGET_ID],
    );
    const originalIds = new Set(originalUsers.map((user) => user.id));
    expect(current.filter((user) => originalIds.has(user.id))).toEqual(originalUsers);
  });
});
