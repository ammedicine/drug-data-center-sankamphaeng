import Link from "next/link";
import { AuthLayout } from "@/components/ui/auth-layout";
import { ForgotPasswordForm } from "./forgot-password-form";

export const metadata = { title: "ลืมรหัสผ่าน" };
export default function ForgotPasswordPage() {
  return <AuthLayout title="ลืมรหัสผ่าน" description="ระบบจะตอบแบบเดียวกันเสมอเพื่อปกป้องข้อมูลบัญชี" footer={<Link href="/login" className="font-medium text-brand hover:underline">กลับหน้าเข้าสู่ระบบ</Link>}><ForgotPasswordForm /></AuthLayout>;
}
