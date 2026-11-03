"use client";

import Link from "next/link";
import { useActionState } from "react";
import { useFormStatus } from "react-dom";

import { Button, Field, buttonClass, inputClass } from "@/components/ui/primitives";

import { registerAction, type RegisterState } from "./actions";

function SubmitButton() {
  const { pending } = useFormStatus();
  return (
    <Button type="submit" disabled={pending} className="w-full">
      {pending ? "กำลังสมัคร..." : "สมัครสมาชิก"}
    </Button>
  );
}

export function RegisterForm() {
  const [state, formAction] = useActionState<RegisterState, FormData>(registerAction, {});

  if (state.success) {
    return (
      <div className="space-y-4">
        <div className="rounded-lg bg-ok-soft px-4 py-3 text-sm text-ok">
          <p className="font-semibold">สมัครสมาชิกเรียบร้อย</p>
          <p className="mt-1">{state.success}</p>
        </div>
        <div className="space-y-2 text-sm text-ink-soft">
          <p>กรุณายืนยันอีเมลก่อนใช้งานระบบกู้คืนรหัสผ่าน</p>
          <p>การยืนยันอีเมลและการอนุมัติบัญชีจากผู้ดูแลระบบเป็นคนละขั้นตอน</p>
        </div>
        {process.env.NODE_ENV !== "production" && state.developmentVerificationUrl ? (
          <a
            href={state.developmentVerificationUrl}
            className={buttonClass("primary")}
          >
            เปิดลิงก์ยืนยันอีเมลสำหรับทดสอบ
          </a>
        ) : null}
        <div className="flex flex-wrap gap-3 text-sm">
          <Link href="/resend-verification" className="font-medium text-brand hover:underline">
            ส่งลิงก์ยืนยันอีเมลอีกครั้ง
          </Link>
          <Link href="/login" className="font-medium text-brand hover:underline">
            ไปหน้าเข้าสู่ระบบ
          </Link>
        </div>
      </div>
    );
  }

  return (
    <form action={formAction} className="space-y-4" noValidate>
      {state.error ? (
        <p role="alert" className="rounded-lg bg-danger-soft px-3 py-2 text-xs text-danger">
          {state.error}
        </p>
      ) : null}

      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="ชื่อ-นามสกุล" error={state.fieldErrors?.fullName}>
          <input
            name="fullName"
            required
            className={inputClass}
            placeholder="สมชาย ใจดี"
            defaultValue={state.values?.fullName}
          />
        </Field>
        <Field label="ตำแหน่ง" error={state.fieldErrors?.position}>
          <input
            name="position"
            required
            className={inputClass}
            placeholder="พยาบาลวิชาชีพ"
            defaultValue={state.values?.position}
          />
        </Field>
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        <Field
          label="รหัสสถานบริการ"
          hint="ตัวเลข 5 หลัก เช่น 05957"
          error={state.fieldErrors?.facilityCode}
        >
          <input
            name="facilityCode"
            required
            inputMode="numeric"
            maxLength={5}
            className={inputClass}
            placeholder="05957"
            defaultValue={state.values?.facilityCode}
          />
        </Field>
        <Field label="ชื่อสถานบริการ" error={state.fieldErrors?.facilityName}>
          <input
            name="facilityName"
            required
            className={inputClass}
            placeholder="รพ.สต.บ้านกอสะเลียม"
            defaultValue={state.values?.facilityName}
          />
        </Field>
      </div>

      <Field
        label="ชื่อผู้ใช้ (user id)"
        hint="ใช้เข้าสู่ระบบ 4-60 ตัว a-z 0-9 . _ -"
        error={state.fieldErrors?.username}
      >
        <input
          name="username"
          required
          autoComplete="username"
          className={inputClass}
          placeholder="somchai.j"
          defaultValue={state.values?.username}
        />
      </Field>

      <Field
        label="อีเมล"
        hint="ใช้สำหรับยืนยันบัญชีและกู้คืนรหัสผ่าน"
        error={state.fieldErrors?.email}
      >
        <input
          name="email"
          type="email"
          required
          autoComplete="email"
          className={inputClass}
          defaultValue={state.values?.email}
        />
      </Field>

      <div className="grid gap-4 sm:grid-cols-2">
        <Field
          label="รหัสผ่าน"
          hint="อย่างน้อย 10 ตัว มีตัวอักษรและตัวเลข"
          error={state.fieldErrors?.password}
        >
          <input
            key={`password-${state.attempt ?? 0}`}
            name="password"
            type="password"
            required
            autoComplete="new-password"
            className={inputClass}
          />
        </Field>
        <Field label="ยืนยันรหัสผ่าน" error={state.fieldErrors?.confirmPassword}>
          <input
            key={`confirm-password-${state.attempt ?? 0}`}
            name="confirmPassword"
            type="password"
            required
            autoComplete="new-password"
            className={inputClass}
          />
        </Field>
      </div>

      <p className="rounded-lg bg-canvas px-3 py-2 text-xs text-muted">
        บัญชีใหม่จะเห็นข้อมูลเฉพาะสถานบริการที่ระบุเท่านั้น และต้องรอ
        <strong className="font-medium"> ผู้ดูแลระบบส่วนกลาง </strong>
        อนุมัติก่อนจึงจะเข้าใช้งานได้
      </p>

      <SubmitButton />
    </form>
  );
}
