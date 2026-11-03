"use client";

import { useActionState } from "react";

import { Button, Field, buttonClass, inputClass } from "@/components/ui/primitives";

import { resendVerificationAction, type ResendVerificationState } from "./actions";

export function ResendVerificationForm() {
  const [state, action] = useActionState<ResendVerificationState, FormData>(
    resendVerificationAction,
    {},
  );

  return (
    <form action={action} className="space-y-4">
      {state.success ? (
        <p className="rounded-lg bg-ok-soft px-3 py-2 text-sm text-ok">{state.success}</p>
      ) : null}
      {process.env.NODE_ENV !== "production" && state.developmentVerificationUrl ? (
        <a href={state.developmentVerificationUrl} className={buttonClass("primary") + " w-full"}>
          เปิดลิงก์ยืนยันอีเมลสำหรับทดสอบ
        </a>
      ) : null}
      <Field label="อีเมล">
        <input name="email" type="email" required autoComplete="email" className={inputClass} />
      </Field>
      <Button type="submit" className="w-full">
        ส่งลิงก์ยืนยันอีกครั้ง
      </Button>
    </form>
  );
}
