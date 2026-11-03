import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import {
  AccountAndEmailStatus,
  type AccountStatus,
} from "@/components/ui/account-and-email-status";

function renderStatus(accountStatus: AccountStatus, emailVerifiedAt: string | null): string {
  return renderToStaticMarkup(
    createElement(AccountAndEmailStatus, { accountStatus, emailVerifiedAt }),
  );
}

describe("admin user email-verification status", () => {
  it("shows the verified badge for chaiya003 independently from account approval", () => {
    const html = renderStatus("pending", "2026-11-02T18:59:00.000Z");

    expect(html).toContain("ยืนยันอีเมลแล้ว");
    expect(html).toContain("รออนุมัติ");
    expect(html).not.toContain("ยังไม่ยืนยันอีเมล");
  });

  it("shows the unverified badge even when an account is active", () => {
    const html = renderStatus("active", null);

    expect(html).toContain("ยังไม่ยืนยันอีเมล");
    expect(html).toContain("ใช้งาน");
    expect(html).not.toContain("ยืนยันอีเมลแล้ว");
  });

  it.each([
    ["pending", "รออนุมัติ"],
    ["active", "ใช้งาน"],
    ["inactive", "ปิดใช้งาน"],
  ] as const)("preserves the %s account-status label", (status, label) => {
    expect(renderStatus(status, null)).toContain(label);
  });

  it("wraps the two independent badges on narrow table cells", () => {
    const html = renderStatus("active", "2026-11-02T18:59:00.000Z");

    expect(html).toContain("flex-wrap");
    expect(html).toContain("whitespace-nowrap");
  });
});
