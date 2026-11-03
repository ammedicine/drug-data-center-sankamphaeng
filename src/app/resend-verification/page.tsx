import Link from "next/link";
import { AuthLayout } from "@/components/ui/auth-layout";
import { ResendVerificationForm } from "./resend-verification-form";
export const metadata = { title: "ส่งลิงก์ยืนยันอีเมลอีกครั้ง" };
export default function ResendVerificationPage() { return <AuthLayout title="ส่งลิงก์ยืนยันอีเมลอีกครั้ง" description="ระบบจะตอบแบบเดียวกันเสมอเพื่อปกป้องข้อมูลบัญชี" footer={<Link href="/login" className="font-medium text-brand hover:underline">กลับหน้าเข้าสู่ระบบ</Link>}><ResendVerificationForm /></AuthLayout>; }
