import { AuthLayout } from "@/components/ui/auth-layout";
import { ResetPasswordForm } from "./reset-password-form";
export const metadata = { title: "ตั้งรหัสผ่านใหม่" };
export default async function ResetPasswordPage({ searchParams }: { searchParams: Promise<{ token?: string }> }) { const { token = "" } = await searchParams; return <AuthLayout title="ตั้งรหัสผ่านใหม่" description="ลิงก์ใช้ได้ครั้งเดียวและมีเวลาจำกัด"><ResetPasswordForm token={token} /></AuthLayout>; }
