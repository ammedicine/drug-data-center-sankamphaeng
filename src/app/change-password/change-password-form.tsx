"use client";

import { useActionState } from "react";
import { useFormStatus } from "react-dom";

import { Button, Field, inputClass } from "@/components/ui/primitives";
import { logoutAction } from "@/app/login/actions";

import { changePasswordAction, type ChangePasswordState } from "./actions";

function SubmitButton() {
  const { pending } = useFormStatus();
  return (
    <Button type="submit" className="w-full" disabled={pending}>
      {pending ? "กำลังบันทึก..." : "ตั้งรหัสผ่านใหม่"}
    </Button>
  );
}

export function ChangePasswordForm() {
  const [state, action] = useActionState<ChangePasswordState, FormData>(
    changePasswordAction,
    {},
  );

  return (
    <div className="space-y-4">
      <form action={action} className="space-y-4">
        {state.error ? (
          <p className="rounded-lg bg-danger-soft px-3 py-2 text-sm text-danger">{state.error}</p>
        ) : null}
        <Field label="รหัสผ่านใหม่" hint="อย่างน้อย 10 ตัว มีตัวอักษรและตัวเลข">
          <input
            name="newPassword"
            type="password"
            required
            autoComplete="new-password"
            className={inputClass}
          />
        </Field>
        <Field label="ยืนยันรหัสผ่านใหม่">
          <input
            name="confirmPassword"
            type="password"
            required
            autoComplete="new-password"
            className={inputClass}
          />
        </Field>
        <SubmitButton />
      </form>
      <form action={logoutAction}>
        <Button type="submit" variant="secondary" className="w-full">
          ออกจากระบบ
        </Button>
      </form>
    </div>
  );
}
