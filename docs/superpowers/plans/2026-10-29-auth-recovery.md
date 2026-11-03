# Auth Recovery Local-First Implementation Plan

**Spec:** `docs/AUTH_RECOVERY.md`

**Constraints:** local MySQL `127.0.0.1:3306/sdc_fleet_central` only; additive migration `0015`; preserve bootstrap account and existing login; no commit, push, deploy, Production/TiDB/JHCIS access, or Agent changes.

## Task 1: Persistence and pure security primitives

Write failing focused tests for email normalization, `.local` rejection, raw-token hashing, purpose isolation, terminal `used_at`, expiry, and wrong-purpose handling. Add the schema model and generate migration `0015_auth_recovery`; implement the minimal primitives and transactional token service until those tests pass.

## Task 2: Verification and password-reset services

Write failing integration tests for atomic verification, single use, approval independence, reset eligibility, password policy, password hash/session epoch change, old/new password behavior, reset-token replacement, and required audits. Implement transactional service behavior and provider-neutral local delivery.

## Task 3: Public registration and recovery UI

Write failing focused tests for required real registration email, generic forgot-password response, resend/verify/reset flows, and rate limits. Update registration without synthetic email and add public forgot/reset/verify routes and login link. Preserve administrative approval and legacy login.

## Task 4: Local migration and end-to-end verification

Reconfirm the exact local database target and journal through `0014`, apply only migration `0015`, verify schema and bootstrap row invariants, create a separate local-only test account, and exercise verification/reset through the real local flow. Run focused auth tests, lint, typecheck, and production build. Review the final diff and keep localhost running for owner review.

## Review focus

Check token-purpose isolation, conditional updates under concurrency, atomic audit/state changes, production delivery fail-closed behavior, account-enumeration resistance, existing-login compatibility, and absence of secrets or non-local database access.
