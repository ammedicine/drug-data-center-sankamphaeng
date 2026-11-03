"use client";

import Link from "next/link";
import { useActionState } from "react";

import { emailVerificationErrorMessage } from "@/lib/auth/email-verification-ui";
import { Button, buttonClass } from "@/components/ui/primitives";

import { verifyEmailAction, type VerifyEmailState } from "./actions";

export function VerifyEmailForm({ token }: { token: string }) {
  const [state, action] = useActionState<VerifyEmailState, FormData>(verifyEmailAction, {});
  const error = state.error ?? (!token ? emailVerificationErrorMessage("INVALID_OR_USED") : undefined);

  return (
    <form action={action} className="space-y-4">
      <input type="hidden" name="token" value={token} />
      {state.success ? (
        <div className="rounded-lg bg-ok-soft px-4 py-3 text-sm text-ok">
          <p className="font-semibold">{state.success}</p>
          <p className="mt-1">อีเมลของคุณได้รับการยืนยันแล้ว</p>
          <p className="mt-1">
            บัญชีอาจยังต้องรอการอนุมัติจากผู้ดูแลระบบ หากอนุมัติแล้วสามารถเข้าสู่ระบบได้
          </p>
        </div>
      ) : null}
      {error ? (
        <p role="alert" className="rounded-lg bg-danger-soft px-3 py-2 text-sm text-danger">
          {error}
        </p>
      ) : null}
      {!state.success && !error ? (
        <Button type="submit" className="w-full">
          ยืนยันอีเมล
        </Button>
      ) : null}
      {state.success ? (
        <Link href="/login" className={buttonClass("primary") + " w-full"}>
          ไปหน้าเข้าสู่ระบบ
        </Link>
      ) : null}
      {error ? (
        <Link href="/resend-verification" className={buttonClass("secondary") + " w-full"}>
          ส่งลิงก์ยืนยันใหม่
        </Link>
      ) : null}
    </form>
  );
}
