export interface RegistrationValues {
  fullName: string;
  position: string;
  username: string;
  email: string;
  facilityCode: string;
  facilityName: string;
}

export type RegistrationField =
  | keyof RegistrationValues
  | "password"
  | "confirmPassword";

export interface RegisterState {
  error?: string;
  success?: string;
  developmentVerificationUrl?: string;
  values?: RegistrationValues;
  fieldErrors?: Partial<Record<RegistrationField, string>>;
  attempt?: number;
}

/** Extract only values that are safe to return from a failed server action. */
export function safeRegistrationValues(formData: FormData): RegistrationValues {
  return {
    fullName: String(formData.get("fullName") ?? "").trim(),
    position: String(formData.get("position") ?? "").trim(),
    username: String(formData.get("username") ?? "")
      .trim()
      .toLowerCase(),
    email: String(formData.get("email") ?? "")
      .trim()
      .toLowerCase(),
    facilityCode: String(formData.get("facilityCode") ?? "").trim(),
    facilityName: String(formData.get("facilityName") ?? "").trim(),
  };
}

export function registrationFailure(
  previous: RegisterState,
  values: RegistrationValues,
  error: string,
  fieldErrors?: RegisterState["fieldErrors"],
): RegisterState {
  return {
    error,
    values,
    fieldErrors,
    attempt: (previous.attempt ?? 0) + 1,
  };
}
