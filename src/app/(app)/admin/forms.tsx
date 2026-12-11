"use client";

import { useActionState, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { CalendarDays, ChevronUp, Ellipsis, Plus, X } from "lucide-react";
import { useFormStatus } from "react-dom";

import { Button, Field, Notice, inputClass } from "@/components/ui/primitives";

import {
  createAgentAction,
  createFacilityAction,
  createUserAction,
  deleteAgentAction,
  purgeFacilityDataAction,
  reissueEnrollmentTokenAction,
  requestSyncAction,
  requestVerifyAction,
  revokeAgentAction,
  toggleFacilityAction,
  toggleUserAction,
  type ActionState,
} from "./actions";

function Feedback({ state }: { state: ActionState }) {
  if (!state.error && !state.success) return null;
  return (
    <Notice tone={state.error ? "danger" : "ok"}>{state.error ?? state.success}</Notice>
  );
}

function Submit({
  label,
  variant = "primary",
  block = false,
  accessibleLabel,
}: {
  label: string;
  variant?: "primary" | "secondary" | "danger";
  /** stretch to the container, so buttons stacked in a cell share one width */
  block?: boolean;
  accessibleLabel?: string;
}) {
  const { pending } = useFormStatus();
  return (
    <Button
      type="submit"
      variant={variant}
      disabled={pending}
      data-agent-action-pending={pending}
      aria-label={pending ? "กำลังบันทึก..." : accessibleLabel}
      size="sm"
      className={block ? "w-full justify-center" : undefined}
    >
      {pending ? "กำลังบันทึก..." : label}
    </Button>
  );
}

/** Enrollment token is displayed once; it is never persisted in plaintext. */
function TokenPanel({ state }: { state: ActionState }) {
  if (!state.enrollmentToken) return null;
  return (
    <div className="rounded-[8px] border border-brand-line bg-brand-soft p-4">
      <p className="text-xs font-semibold text-brand-ink">
        รหัสลงทะเบียน (แสดงครั้งเดียว - หมดอายุ{" "}
        {state.enrollmentExpiresAt
          ? new Date(state.enrollmentExpiresAt).toLocaleString("th-TH")
          : "-"}
        )
      </p>
      <code className="mt-2 block break-all rounded-[6px] border border-brand-line bg-surface px-3 py-2 text-xs text-ink">
        {state.enrollmentToken}
      </code>
      <p className="mt-2 text-xs text-brand-ink">
        คัดลอกไปวางในโปรแกรมเชื่อมข้อมูลที่เครื่องของ รพ.สต. ที่แท็บ &quot;ตั้งค่า&quot; &rarr;
        ลงทะเบียนกับระบบศูนย์กลาง · <span className="font-medium">ห้ามส่งผ่านช่องทางสาธารณะ</span>
      </p>
    </div>
  );
}

function AgentDialog({ open, title, onClose, children }: {
  open: boolean;
  title: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useId();

  useEffect(() => {
    const element = dialog.current;
    if (open && element && !element.open) element.showModal();
    if (!open && element?.open) element.close();
  }, [open]);

  return (
    <dialog
      ref={dialog}
      aria-labelledby={heading}
      onClose={onClose}
      className="m-auto max-h-[85dvh] w-[calc(100%_-_2rem)] max-w-md overflow-y-auto whitespace-normal rounded-xl border border-line bg-surface p-0 text-left text-ink shadow-xl backdrop:bg-slate-950/40"
    >
      <div className="flex items-start justify-between gap-3 border-b border-line px-4 py-3">
        <h3 id={heading} className="min-w-0 break-words pt-1 text-sm font-semibold">{title}</h3>
        <Button
          variant="secondary"
          size="sm"
          aria-label="ปิด"
          className="shrink-0"
          onClick={() => dialog.current?.close()}
        >
          <X aria-hidden className="size-4" />
        </Button>
      </div>
      <div className="space-y-3 p-4">{children}</div>
    </dialog>
  );
}

function ActionFeedbackDialog({ state, title }: { state: ActionState; title: string }) {
  const [dismissed, setDismissed] = useState<ActionState>();
  const visible = state !== dismissed && Boolean(state.error || state.success || state.enrollmentToken);
  return (
    <AgentDialog open={visible} title={title} onClose={() => setDismissed(state)}>
      {visible ? <><Feedback state={state} /><TokenPanel state={state} /></> : null}
    </AgentDialog>
  );
}

export function CollapsibleForm({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <Button
        variant="secondary"
        size="sm"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        icon={open ? ChevronUp : Plus}
      >
        {open ? "ปิดฟอร์ม" : label}
      </Button>
      {open ? children : null}
    </div>
  );
}

export function FacilityForm() {
  const [state, action] = useActionState<ActionState, FormData>(createFacilityAction, {});
  return (
    <form action={action} className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
      <div className="sm:col-span-2 lg:col-span-3">
        <Feedback state={state} />
      </div>
      <Field label="รหัสสถานบริการ">
        <input name="code" required className={inputClass} placeholder="RPST-01" />
      </Field>
      <Field label="pcucode ของ JHCIS" hint="ตัวเลข 5 หลัก เช่น 05957 (อ่านจาก office.offid)">
        <input name="jhcisPcucode" required maxLength={5} className={inputClass} placeholder="05957" />
      </Field>
      <Field label="ชื่อสถานบริการ">
        <input name="name" required className={inputClass} placeholder="รพ.สต.บ้าน..." />
      </Field>
      <Field label="จังหวัด">
        <input name="province" className={inputClass} defaultValue="เชียงใหม่" />
      </Field>
      <Field label="อำเภอ">
        <input name="district" className={inputClass} defaultValue="สันกำแพง" />
      </Field>
      <Field label="ตำบล">
        <input name="subdistrict" className={inputClass} />
      </Field>
      <div className="flex items-end">
        <Submit label="เพิ่มสถานบริการ" />
      </div>
    </form>
  );
}

export function FacilityToggleForm({
  facilityId,
  isActive,
}: {
  facilityId: string;
  isActive: boolean;
}) {
  const [, action] = useActionState<ActionState, FormData>(toggleFacilityAction, {});
  return (
    <form action={action}>
      <input type="hidden" name="facilityId" value={facilityId} />
      <input type="hidden" name="isActive" value={String(!isActive)} />
      <Submit label={isActive ? "ปิดใช้งาน" : "เปิดใช้งาน"} variant={isActive ? "danger" : "primary"} />
    </form>
  );
}

export function AgentForm({
  facilities,
}: {
  facilities: Array<{ id: string; code: string; name: string }>;
}) {
  const [state, action] = useActionState<ActionState, FormData>(createAgentAction, {});
  return (
    <form action={action} className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
      <div className="sm:col-span-2 lg:col-span-4 space-y-3">
        <ActionFeedbackDialog state={state} title="ลงทะเบียน Agent ใหม่" />
      </div>
      <Field label="สถานบริการ">
        <select name="facilityId" required className={inputClass}>
          {facilities.map((f) => (
            <option key={f.id} value={f.id}>
              {f.code} · {f.name}
            </option>
          ))}
        </select>
      </Field>
      <Field label="ชื่อ Agent">
        <input name="name" required className={inputClass} placeholder="JHCIS-PC-01" />
      </Field>
      <Field label="ความถี่การซิงก์">
        <select name="syncIntervalMinutes" defaultValue="60" className={inputClass}>
          <option value="15">ทุก 15 นาที</option>
          <option value="30">ทุก 30 นาที</option>
          <option value="60">ทุก 1 ชั่วโมง</option>
          <option value="180">ทุก 3 ชั่วโมง</option>
          <option value="720">ทุก 12 ชั่วโมง</option>
          <option value="1440">วันละครั้ง</option>
        </select>
      </Field>
      <div className="flex items-end">
        <Submit label="สร้าง Agent" />
      </div>
    </form>
  );
}

export function AgentTokenForm({
  agentId,
  // The admin area talks to people who know what a token is; the สถานะการนำเข้า
  // page talks to whoever is standing at the รพ.สต. installing the thing.
  label = "ออก token ใหม่",
}: {
  agentId: string;
  label?: string;
}) {
  const [state, action] = useActionState<ActionState, FormData>(reissueEnrollmentTokenAction, {});
  return (
    <div className="space-y-2">
      <form action={action}>
        <input type="hidden" name="agentId" value={agentId} />
        <Submit label={label} />
      </form>
      <TokenPanel state={state} />
      {state.error ? <Feedback state={state} /> : null}
    </div>
  );
}

export function AgentRevokeForm({ agentId }: { agentId: string }) {
  const [state, action] = useActionState<ActionState, FormData>(revokeAgentAction, {});
  return (
    <form
      action={action}
      onSubmit={(event) => {
        if (!confirm("ยืนยันการถอนสิทธิ์ Agent นี้? Agent จะไม่สามารถส่งข้อมูลได้อีก")) {
          event.preventDefault();
        }
      }}
    >
      <input type="hidden" name="agentId" value={agentId} />
      <Submit label="ถอนสิทธิ์" variant="danger" />
      {state.error ? <Feedback state={state} /> : null}
    </form>
  );
}

function SyncNowForm({ agentId, agentName, range = false }: {
  agentId: string;
  agentName: string;
  range?: boolean;
}) {
  const [state, action] = useActionState<ActionState, FormData>(requestSyncAction, {});

  return (
    <>
      <form action={action} className="space-y-2">
        <input type="hidden" name="agentId" value={agentId} />

        {/* Without a window the agent carries on from where it left off, which
            is what is wanted almost every time. The window is for the case it
            cannot handle by itself: a period already delivered but known to be
            wrong, which an incremental run would never look at again. */}
        {range ? (
          <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="block min-w-0 text-xs text-muted">
              <span className="mb-1.5 block font-medium">ตั้งแต่วันที่รับบริการ</span>
              <input type="date" name="from" required className={`${inputClass} block min-w-0 max-w-full`} />
            </label>
            <label className="block min-w-0 text-xs text-muted">
              <span className="mb-1.5 block font-medium">ถึงวันที่รับบริการ</span>
              <input type="date" name="to" required className={`${inputClass} block min-w-0 max-w-full`} />
            </label>
          </div>
        ) : null}

        <Submit label={range ? "ซิงก์ตามช่วงที่เลือก" : "สั่งซิงก์เดี๋ยวนี้"} />
      </form>
      {range ? <Feedback state={state} /> : <ActionFeedbackDialog state={state} title={agentName} />}
    </>
  );
}

function VerifyDataForm({ agentId, agentName }: { agentId: string; agentName: string }) {
  const [state, action] = useActionState<ActionState, FormData>(requestVerifyAction, {});
  return (
    <>
      <form action={action}>
        <input type="hidden" name="agentId" value={agentId} />
        <Submit label="ตรวจข้อมูล" accessibleLabel="ตรวจสอบความครบถ้วน" variant="secondary" />
      </form>
      <ActionFeedbackDialog state={state} title={agentName} />
    </>
  );
}

const AGENT_ACTION_LABELS = {
  range: "เลือกช่วงวันที่",
  token: "ออก token ใหม่",
  revoke: "ถอนสิทธิ์",
  delete: "ลบออกจากระบบ",
} as const;

export function AgentRowActions({ agentId, agentName, disabled = false, mode }: {
  agentId: string;
  agentName: string;
  disabled?: boolean;
  mode: "manage" | "sync";
}) {
  const [panel, setPanel] = useState<keyof typeof AGENT_ACTION_LABELS | null>(null);
  const menuId = useId();
  const menu = useRef<HTMLDivElement>(null);
  const menuButton = useRef<HTMLButtonElement>(null);
  const isManage = mode === "manage";
  const openPanel = (value: keyof typeof AGENT_ACTION_LABELS) => {
    menu.current?.hidePopover();
    menuButton.current?.focus();
    setPanel(value);
  };
  if (!isManage && disabled) return null;

  return (
    <div className={isManage
      ? "inline-flex items-center justify-end gap-1.5 whitespace-nowrap text-left no-print"
      : "inline-grid grid-cols-[1fr_auto] items-center justify-end gap-1 whitespace-nowrap text-left no-print xl:inline-flex xl:gap-1.5"}>
      {!disabled ? <SyncNowForm agentId={agentId} agentName={agentName} /> : null}
      {isManage ? (
        <>
          <Button
            variant="secondary"
            size="sm"
            aria-label={`การทำงานเพิ่มเติม · ${agentName}`}
            popoverTarget={menuId}
            onClick={(event) => {
              menuButton.current = event.currentTarget;
              const rect = event.currentTarget.getBoundingClientRect();
              if (menu.current) {
                menu.current.style.left = `${Math.max(8, rect.right - 200)}px`;
                menu.current.style.top = `${rect.bottom + 160 > window.innerHeight
                  ? Math.max(8, rect.top - 160)
                  : rect.bottom + 4}px`;
              }
            }}
          >
            <Ellipsis aria-hidden className="size-4" />
          </Button>
          <div
            ref={menu}
            id={menuId}
            popover="auto"
            className="fixed inset-auto m-0 w-[200px] rounded-lg border border-line bg-surface p-1.5 text-sm text-ink shadow-lg"
          >
            {(disabled ? ["token", "delete"] as const : ["range", "token", "revoke", "delete"] as const)
              .map((value) => (
                <button
                  key={value}
                  type="button"
                  onClick={() => openPanel(value)}
                  className={`block w-full rounded-md px-3 py-2 text-left hover:bg-raised focus-visible:bg-raised ${value === "revoke" || value === "delete" ? "text-danger" : ""}`}
                >
                  {AGENT_ACTION_LABELS[value]}
                </button>
              ))}
          </div>
        </>
      ) : (
        <>
          <Button
            variant="secondary"
            size="sm"
            aria-label={`เลือกช่วงวันที่ · ${agentName}`}
            title="เลือกช่วงวันที่"
            onClick={() => setPanel("range")}
          >
            <CalendarDays aria-hidden className="size-4" />
          </Button>
          <div className="col-span-2 justify-self-end">
            <VerifyDataForm agentId={agentId} agentName={agentName} />
          </div>
        </>
      )}
      <AgentDialog
        open={panel !== null}
        title={panel ? `${AGENT_ACTION_LABELS[panel]} · ${agentName}` : agentName}
        onClose={() => setPanel(null)}
      >
        {panel === "range" ? <SyncNowForm agentId={agentId} agentName={agentName} range /> : null}
        {panel === "token" ? <AgentTokenForm agentId={agentId} /> : null}
        {panel === "revoke" ? <AgentRevokeForm agentId={agentId} /> : null}
        {panel === "delete" ? <AgentDeleteForm agentId={agentId} agentName={agentName} /> : null}
      </AgentDialog>
    </div>
  );
}

export function UserForm({
  facilities,
  allowSuperAdmin,
}: {
  facilities: Array<{ id: string; code: string; name: string }>;
  allowSuperAdmin: boolean;
}) {
  const [state, action] = useActionState<ActionState, FormData>(createUserAction, {});
  const [role, setRole] = useState("USER");

  return (
    <form action={action} className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
      <div className="sm:col-span-2 lg:col-span-3">
        <Feedback state={state} />
      </div>
      <Field label="ชื่อผู้ใช้ (user id)" hint="4-60 ตัว a-z 0-9 . _ -">
        <input name="username" required className={inputClass} placeholder="somchai.j" />
      </Field>
      <Field label="ชื่อ-นามสกุล">
        <input name="fullName" required className={inputClass} />
      </Field>
      <Field label="ตำแหน่ง">
        <input name="position" className={inputClass} placeholder="พยาบาลวิชาชีพ" />
      </Field>
      <Field label="อีเมล">
        <input name="email" type="email" required className={inputClass} />
      </Field>
      <Field label="รหัสผ่านเริ่มต้น" hint="อย่างน้อย 10 ตัวอักษร มีตัวอักษรและตัวเลข">
        <input name="password" type="password" required className={inputClass} />
      </Field>
      <Field label="บทบาท">
        <select
          name="role"
          value={role}
          onChange={(e) => setRole(e.target.value)}
          className={inputClass}
        >
          <option value="USER">ผู้ใช้งาน (เห็นสถานบริการตัวเอง)</option>
          <option value="FACILITY_ADMIN">ผู้ดูแลสถานบริการ</option>
          {allowSuperAdmin ? <option value="ADMIN">แอดมิน (ดูได้ทุกสถานบริการ)</option> : null}
          {allowSuperAdmin ? (
            <option value="SUPER_ADMIN">ผู้ดูแลระบบส่วนกลาง (จัดการได้ทั้งหมด)</option>
          ) : null}
        </select>
      </Field>
      <Field label="สถานบริการ">
        <select
          name="facilityId"
          className={inputClass}
          disabled={role === "SUPER_ADMIN" || role === "ADMIN"}
        >
          <option value="">- ไม่ผูกสถานบริการ -</option>
          {facilities.map((f) => (
            <option key={f.id} value={f.id}>
              {f.code} · {f.name}
            </option>
          ))}
        </select>
      </Field>
      <div className="flex items-end">
        <Submit label="สร้างผู้ใช้" />
      </div>
    </form>
  );
}

export function UserToggleForm({
  userId,
  isActive,
  pending = false,
}: {
  userId: string;
  isActive: boolean;
  /** never approved yet - the button reads "อนุมัติ" instead of "เปิดใช้งาน" */
  pending?: boolean;
}) {
  const [state, action] = useActionState<ActionState, FormData>(toggleUserAction, {});
  return (
    <form action={action}>
      <input type="hidden" name="userId" value={userId} />
      <input type="hidden" name="isActive" value={String(!isActive)} />
      <Submit
        label={isActive ? "ปิดใช้งาน" : pending ? "อนุมัติ" : "เปิดใช้งาน"}
        variant={isActive ? "danger" : "primary"}
      />
      {state.error ? <Feedback state={state} /> : null}
    </form>
  );
}

export function AgentDeleteForm({ agentId, agentName }: { agentId: string; agentName: string }) {
  const [state, action] = useActionState<ActionState, FormData>(deleteAgentAction, {});
  return (
    <form
      action={action}
      onSubmit={(event) => {
        if (
          !confirm(
            `ลบ ${agentName} ออกจากระบบ?\n\n` +
              `เครื่องที่ติดตั้งไว้จะใช้งานไม่ได้ทันที และต้องลงทะเบียนใหม่ด้วยรหัสใหม่\n` +
              `ข้อมูลการจ่ายยาที่เคยส่งมาแล้วจะไม่ถูกลบ`,
          )
        ) {
          event.preventDefault();
        }
      }}
    >
      <input type="hidden" name="agentId" value={agentId} />
      <Submit label="ลบออกจากระบบ" variant="danger" />
      {state.error ? <Feedback state={state} /> : null}
      {state.success ? <Feedback state={state} /> : null}
    </form>
  );
}

/**
 * Clearing a facility's dispensing records.
 *
 * Kept deliberately awkward: the scope has to be chosen, the facility code has
 * to be typed, and the browser asks once more. This is the only control in the
 * system that destroys data an agent spent hours delivering.
 */
export function FacilityPurgeForm({
  facilityId,
  facilityCode,
  facilityName,
}: {
  facilityId: string;
  facilityCode: string;
  facilityName: string;
}) {
  const [state, action] = useActionState<ActionState, FormData>(purgeFacilityDataAction, {});
  const [scope, setScope] = useState<"range" | "all">("range");
  const request = useRef<{ key: string; id: string } | null>(null);
  const requestId = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (state.success) request.current = null;
  }, [state]);

  return (
    <form
      action={action}
      className="space-y-3"
      onSubmit={(event) => {
        const what = scope === "all" ? "ข้อมูลทั้งหมด" : "ข้อมูลในช่วงวันที่ที่เลือก";
        if (!confirm(`ล้าง${what}ของ ${facilityName}?\n\nระบบจะลบข้อมูลถาวรโดยไม่สำรอง และปิดสิทธิ์ของรอบซิงก์เดิมที่ทับช่วงนี้`)) {
          event.preventDefault();
          return;
        }
        const submitted = new FormData(event.currentTarget);
        const key = JSON.stringify([scope, submitted.get("from"), submitted.get("to")]);
        if (!request.current || request.current.key !== key) request.current = { key, id: crypto.randomUUID() };
        if (requestId.current) requestId.current.value = request.current.id;
      }}
    >
      <input type="hidden" name="facilityId" value={facilityId} />
      <input type="hidden" name="purgeRequestId" ref={requestId} />

      <div className="flex flex-wrap gap-4">
        {(
          [
            ["range", "เลือกช่วงวันที่รับบริการ"],
            ["all", "ล้างทั้งหมด"],
          ] as Array<["range" | "all", string]>
        ).map(([value, label]) => (
          <label key={value} className="flex items-center gap-2 text-[13px]">
            <input
              type="radio"
              name="scope"
              value={value}
              checked={scope === value}
              onChange={() => setScope(value)}
            />
            {label}
          </label>
        ))}
      </div>

      {scope === "range" ? (
        <div className="flex flex-wrap gap-3">
          <Field label="ตั้งแต่วันที่รับบริการ">
            <input type="date" name="from" required className={inputClass} />
          </Field>
          <Field label="ถึงวันที่รับบริการ">
            <input type="date" name="to" required className={inputClass} />
          </Field>
        </div>
      ) : null}

      <Field label={`พิมพ์รหัสสถานบริการ "${facilityCode}" เพื่อยืนยัน`}>
        <input
          name="confirm"
          required
          autoComplete="off"
          placeholder={facilityCode}
          className={inputClass}
        />
      </Field>

      <Submit label="ล้างข้อมูล" variant="danger" />
      <Feedback state={state} />
    </form>
  );
}
