import React from "react";

export type AccountStatus = "pending" | "active" | "inactive";

const ACCOUNT_STATUS: Record<AccountStatus, { label: string; className: string }> = {
  active: { label: "ใช้งาน", className: "bg-ok-soft text-ok" },
  pending: { label: "รออนุมัติ", className: "bg-warn-soft text-warn" },
  inactive: { label: "ปิดใช้งาน", className: "bg-raised text-muted" },
};

function Pill({ label, className }: { label: string; className: string }) {
  return (
    <span
      className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium ${className}`}
    >
      <span className="size-1.5 rounded-full bg-current" aria-hidden />
      {label}
    </span>
  );
}

export function AccountAndEmailStatus({
  accountStatus,
  emailVerifiedAt,
}: {
  accountStatus: AccountStatus;
  emailVerifiedAt: string | null;
}) {
  const account = ACCOUNT_STATUS[accountStatus];

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <Pill label={account.label} className={account.className} />
      <Pill
        label={emailVerifiedAt ? "ยืนยันอีเมลแล้ว" : "ยังไม่ยืนยันอีเมล"}
        className={emailVerifiedAt ? "bg-ok-soft text-ok" : "bg-warn-soft text-warn"}
      />
    </div>
  );
}
