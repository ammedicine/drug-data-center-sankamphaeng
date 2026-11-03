import Link from "next/link";
import { AuthLayout } from "@/components/ui/auth-layout";
import { VerifyEmailForm } from "./verify-email-form";
export const metadata = { title: "ยืนยันอีเมล" };
export default async function VerifyEmailPage({ searchParams }: { searchParams: Promise<{ token?: string }> }) { const { token = "" } = await searchParams; return <AuthLayout title="ยืนยันอีเมล" description="การยืนยันอีเมลไม่ใช่การอนุมัติสิทธิ์เข้าใช้งาน" footer={<Link href="/resend-verification" className="font-medium text-brand hover:underline">ขอลิงก์ยืนยันใหม่</Link>}><VerifyEmailForm token={token} /></AuthLayout>; }
