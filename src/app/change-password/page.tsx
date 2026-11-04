import { AuthLayout } from "@/components/ui/auth-layout";
import { requirePasswordChangeUser } from "@/lib/auth/rbac";

import { ChangePasswordForm } from "./change-password-form";

export const metadata = { title: "ตั้งรหัสผ่านใหม่" };

export default async function ChangePasswordPage() {
  await requirePasswordChangeUser();
  return (
    <AuthLayout
      title="ตั้งรหัสผ่านใหม่"
      description="รหัสผ่านปัจจุบันเป็นรหัสชั่วคราว กรุณาตั้งรหัสผ่านถาวรก่อนใช้งานระบบ"
    >
      <ChangePasswordForm />
    </AuthLayout>
  );
}
