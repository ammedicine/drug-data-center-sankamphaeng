"use client";
import Link from "next/link";
import { useActionState } from "react";
import { useFormStatus } from "react-dom";
import { Button, Field, inputClass } from "@/components/ui/primitives";
import { resetPasswordAction, type ResetPasswordState } from "./actions";

function Submit() { const { pending } = useFormStatus(); return <Button type="submit" className="w-full" disabled={pending}>{pending ? "กำลังบันทึก..." : "ตั้งรหัสผ่านใหม่"}</Button>; }
export function ResetPasswordForm({ token }: { token: string }) {
  const [state, action] = useActionState<ResetPasswordState, FormData>(resetPasswordAction, {});
  if (state.success) return <div className="space-y-4"><p className="rounded-lg bg-ok-soft px-3 py-2 text-sm text-ok">{state.success}</p><Link href="/login" className="text-sm font-medium text-brand hover:underline">เข้าสู่ระบบ</Link></div>;
  return <form action={action} className="space-y-4"><input type="hidden" name="token" value={token} />{state.error ? <p role="alert" className="rounded-lg bg-danger-soft px-3 py-2 text-sm text-danger">{state.error}</p> : null}<Field label="รหัสผ่านใหม่" hint="อย่างน้อย 10 ตัว มีตัวอักษรและตัวเลข"><input name="password" type="password" required autoComplete="new-password" className={inputClass} /></Field><Field label="ยืนยันรหัสผ่านใหม่"><input name="confirmPassword" type="password" required autoComplete="new-password" className={inputClass} /></Field><Submit /></form>;
}
