import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
  registrationFailure,
  safeRegistrationValues,
} from "@/lib/auth/registration";

function submittedForm(): FormData {
  const form = new FormData();
  form.set("fullName", " สมชาย ใจดี ");
  form.set("position", " พยาบาลวิชาชีพ ");
  form.set("username", " Somchai.J ");
  form.set("email", " Person@Example.COM ");
  form.set("facilityCode", "05957");
  form.set("facilityName", "รพ.สต.ทดสอบ");
  form.set("password", "SecretPassword123");
  form.set("confirmPassword", "DifferentPassword123");
  return form;
}

describe("registration form action state", () => {
  it("returns every safe non-secret submitted value on validation failure", () => {
    const values = safeRegistrationValues(submittedForm());
    expect(values).toEqual({
      fullName: "สมชาย ใจดี",
      position: "พยาบาลวิชาชีพ",
      username: "somchai.j",
      email: "person@example.com",
      facilityCode: "05957",
      facilityName: "รพ.สต.ทดสอบ",
    });
  });

  it("never includes password or confirmPassword in action state", () => {
    const state = registrationFailure(
      {},
      safeRegistrationValues(submittedForm()),
      "รหัสผ่านไม่ตรงกัน",
      { confirmPassword: "รหัสผ่านทั้งสองช่องไม่ตรงกัน" },
    );
    expect(state).not.toHaveProperty("password");
    expect(state).not.toHaveProperty("confirmPassword");
    expect(state.values).not.toHaveProperty("password");
    expect(state.values).not.toHaveProperty("confirmPassword");
  });

  it("increments the submission attempt so password inputs can remount blank", () => {
    const values = safeRegistrationValues(submittedForm());
    expect(registrationFailure({}, values, "ผิดพลาด").attempt).toBe(1);
    expect(registrationFailure({ attempt: 1 }, values, "ผิดพลาด").attempt).toBe(2);
  });

  it("preserves field-specific errors without losing the general error", () => {
    const state = registrationFailure(
      {},
      safeRegistrationValues(submittedForm()),
      "กรุณาตรวจสอบข้อมูล",
      { email: "รูปแบบอีเมลไม่ถูกต้อง" },
    );
    expect(state.error).toBe("กรุณาตรวจสอบข้อมูล");
    expect(state.fieldErrors?.email).toBe("รูปแบบอีเมลไม่ถูกต้อง");
  });

  it("restores every safe field while remounting both password inputs blank", () => {
    const source = readFileSync("src/app/register/register-form.tsx", "utf8");

    for (const field of [
      "fullName",
      "position",
      "username",
      "email",
      "facilityCode",
      "facilityName",
    ]) {
      expect(source).toContain(`defaultValue={state.values?.${field}}`);
    }

    expect(source).toContain("key={`password-${state.attempt ?? 0}`}");
    expect(source).toContain("key={`confirm-password-${state.attempt ?? 0}`}");
    expect(source).not.toContain("defaultValue={state.values?.password}");
    expect(source).not.toContain("defaultValue={state.values?.confirmPassword}");
    expect(source).toContain("noValidate");
  });
});
