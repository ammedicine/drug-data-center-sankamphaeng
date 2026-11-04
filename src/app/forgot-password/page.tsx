import Link from "next/link";

import { AuthLayout } from "@/components/ui/auth-layout";

export const metadata = { title: "ลืมรหัสผ่าน" };

export default function ForgotPasswordPage() {
  return (
    <AuthLayout
      title="ลืมรหัสผ่าน"
      description="การกู้บัญชีหลักดำเนินการผ่านผู้ดูแลระบบ"
      footer={
        <Link href="/login" className="font-medium text-brand hover:underline">
          กลับหน้าเข้าสู่ระบบ
        </Link>
      }
    >
      <div className="space-y-3">
        <p className="rounded-lg bg-brand-soft px-4 py-3 text-sm font-medium text-brand-ink">
          หากลืมรหัสผ่าน กรุณาติดต่อผู้ดูแลระบบเพื่อขอรหัสผ่านชั่วคราว
        </p>
        <p className="text-sm leading-6 text-muted">
          ผู้ดูแลระบบจะออกรหัสผ่านชั่วคราวให้เพียงครั้งเดียว
          หลังเข้าสู่ระบบคุณต้องตั้งรหัสผ่านถาวรใหม่ก่อนใช้งานหน้าอื่น
        </p>
      </div>
    </AuthLayout>
  );
}
