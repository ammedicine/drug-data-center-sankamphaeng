"use client";

import { useActionState } from "react";
import { useFormStatus } from "react-dom";

import { Button, Field, inputClass } from "@/components/ui/primitives";

import { forgotPasswordAction, type ForgotPasswordState } from "./actions";

function Submit() {
  const { pending } = useFormStatus();
  return <Button type="submit" className="w-full" disabled={pending}>{pending ? "กำลังตรวจสอบ..." : "ขอลิงก์ตั้งรหัสผ่านใหม่"}</Button>;
}

export function ForgotPasswordForm() {
  const [state, action] = useActionState<ForgotPasswordState, FormData>(forgotPasswordAction, {});
  return <form action={action} className="space-y-4">
    {state.success ? <p className="rounded-lg bg-ok-soft px-3 py-2 text-sm text-ok">{state.success}</p> : null}
    <Field label="ชื่อผู้ใช้หรืออีเมล"><input name="identifier" required autoComplete="username" className={inputClass} /></Field>
    <Submit />
  </form>;
}
