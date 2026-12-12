"use client";

import { useEffect, useId, useRef, useState } from "react";
import { FileText } from "lucide-react";

import { Button, inputClass } from "@/components/ui/primitives";
import {
  DIAGNOSTICS_LINE_LIMITS, DIAGNOSTICS_MESSAGES, isDiagnosticsLineLimit,
  type DiagnosticsLineLimit, type DiagnosticsView,
} from "@/lib/shared/agent-diagnostics";

const endpoint = "/api/admin/agent-diagnostics";
const localTime = new Intl.DateTimeFormat("th-TH", {
  timeZone: "Asia/Bangkok", dateStyle: "short", timeStyle: "medium",
});
const requestErrors: Record<string, string> = {
  ALREADY_REQUESTED: "มีคำขอของ Agent นี้อยู่แล้ว กรุณารอจนกว่าจะหมดอายุ",
  UNSUPPORTED: "Agent รุ่นนี้ยังไม่รองรับการอ่านบันทึกจาก Fleet",
  FORBIDDEN: "สิทธิ์ในการดูบันทึกหมดอายุหรือถูกเปลี่ยนแปลง",
};

export function AgentDiagnosticsDialog({ agentId, label, supported, offline }: {
  agentId: string; label: string; supported: boolean; offline: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const submission = useRef<AbortController | null>(null);
  const title = useId();
  const [lines, setLines] = useState<DiagnosticsLineLimit>(100);
  const [request, setRequest] = useState<{ requestId: string; expiresAt: string } | null>(null);
  const [view, setView] = useState<DiagnosticsView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const status = view?.status;

  useEffect(() => {
    if (!request) return;
    const controller = new AbortController();
    let pollTimer: ReturnType<typeof setTimeout>;
    const expire = () => {
      controller.abort();
      clearTimeout(pollTimer);
      setView({ status: "EXPIRED" });
      setRequest(null);
    };
    const deadline = Date.parse(request.expiresAt);
    const expiryTimer = setTimeout(expire, Math.max(0, deadline - Date.now()));
    const poll = async () => {
      try {
        const search = new URLSearchParams({ agentId, requestId: request.requestId });
        const response = await fetch(`${endpoint}?${search}`, { signal: controller.signal, cache: "no-store" });
        if (controller.signal.aborted) return;
        if (response.status === 401 || response.status === 403) {
          setView(null);
          setRequest(null);
          setError(requestErrors.FORBIDDEN);
          return;
        }
        if (response.ok) {
          const result: DiagnosticsView = await response.json();
          if (controller.signal.aborted) return;
          if (Date.now() >= deadline) return expire();
          setView(result);
          if (result.status !== "PENDING") return;
        }
      } catch {
        // A brief network failure is retryable within the server's deadline.
      }
      if (!controller.signal.aborted) pollTimer = setTimeout(poll, 4000);
    };
    if (status === "PENDING") pollTimer = setTimeout(poll, 1000);
    return () => {
      controller.abort();
      clearTimeout(pollTimer);
      clearTimeout(expiryTimer);
    };
  }, [agentId, request, status]);

  function clear() {
    submission.current?.abort();
    setRequest(null);
    setView(null);
    setError("");
    setBusy(false);
  }

  async function start() {
    const controller = new AbortController();
    submission.current = controller;
    setBusy(true);
    setError("");
    setView(null);
    try {
      const response = await fetch(endpoint, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ agentId, lines }), signal: controller.signal, cache: "no-store",
      });
      const result = await response.json();
      if (controller.signal.aborted) return;
      if (!response.ok) {
        setError(requestErrors[result.code] ?? "ส่งคำขอบันทึกไม่สำเร็จ");
        return;
      }
      setView({ status: "PENDING", expiresAt: result.expiresAt });
      setRequest(result);
    } catch {
      if (!controller.signal.aborted) setError("ติดต่อศูนย์กลางไม่สำเร็จ");
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  return (
    <>
      <Button type="button" size="sm" variant="secondary" onClick={() => dialog.current?.showModal()}>
        <FileText className="size-4" aria-hidden /> บันทึก Agent
      </Button>
      <dialog ref={dialog} aria-labelledby={title} onClose={clear}
        className="fixed inset-0 m-auto max-h-[90dvh] w-[min(44rem,calc(100%-2rem))] overflow-auto rounded-xl border border-slate-200 bg-white p-5 text-slate-900 shadow-xl backdrop:bg-slate-950/40">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 id={title} className="text-base font-semibold">บันทึกการทำงานของ Agent</h2>
            <p className="break-words text-sm text-slate-600">{label}</p>
          </div>
          <form method="dialog"><Button type="submit" size="sm" variant="secondary">ปิด</Button></form>
        </div>
        {supported ? (
          <div className="mt-4 flex flex-wrap items-end gap-3">
            <label className="grid gap-1 text-sm">จำนวนบรรทัดล่าสุด
              <select className={inputClass} value={lines} disabled={busy || !!request} onChange={(event) => {
                const value = Number(event.target.value);
                if (isDiagnosticsLineLimit(value)) setLines(value);
              }}>
                {DIAGNOSTICS_LINE_LIMITS.map((limit) => <option key={limit} value={limit}>{limit}</option>)}
              </select>
            </label>
            <Button type="button" disabled={busy || !!request} onClick={() => void start()}>
              {busy ? "กำลังส่งคำขอ…" : "ขอบันทึก"}
            </Button>
          </div>
        ) : <p className="mt-4 text-sm text-slate-600">Agent รุ่นนี้ยังไม่รองรับการอ่านบันทึกจาก Fleet</p>}
        <div className="mt-3 space-y-2 text-sm text-slate-600" aria-live="polite">
          {offline && supported && !view && <p>Agent ออฟไลน์ คำขอจะรอการเชื่อมต่อครั้งถัดไปภายใน 3 นาที</p>}
          {error && <p className="text-rose-700">{error}</p>}
          {view?.status === "PENDING" && <p>กำลังรอ Agent ส่งบันทึก · หมดเวลา {localTime.format(new Date(view.expiresAt))}</p>}
          {view?.status === "EXPIRED" && <p>คำขอหมดอายุ สามารถขอบันทึกใหม่ได้</p>}
          {view?.status === "UNAVAILABLE" && <p>Agent ไม่สามารถอ่านไฟล์บันทึกได้</p>}
          {view?.status === "READY" && <p>{view.entries.length} บรรทัด · ปิดบังข้อมูลละเอียดแล้ว · หมดเวลา {localTime.format(new Date(view.expiresAt))}</p>}
        </div>
        {view?.status === "READY" && (
          <pre aria-label="บันทึกที่ปิดบังข้อมูลแล้ว" tabIndex={0}
            className="mt-3 max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-slate-950 p-3 text-xs leading-relaxed text-slate-100">
            {view.entries.length === 0 ? "ไม่มีบันทึกในไฟล์ที่รองรับ" : view.entries.map(({ timestamp, level, event }) =>
              `${timestamp ? localTime.format(new Date(timestamp)) : "–"}  ${level.toUpperCase()}  ${DIAGNOSTICS_MESSAGES[event]}`).join("\n")}
          </pre>
        )}
      </dialog>
    </>
  );
}
