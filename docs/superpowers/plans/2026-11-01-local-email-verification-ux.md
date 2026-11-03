# Local Email Verification UX Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make registration, resend, and verification usable end-to-end in local development without exposing raw verification URLs in Production.

**Architecture:** Preserve the existing token lifecycle and delivery boundary. Return a typed local-development delivery result from the service, gate it again before Server Action state reaches the browser, and map verification error codes to distinct UI states without changing persistence semantics.

**Tech Stack:** Next.js Server Actions, React `useActionState`, Drizzle/MySQL, Vitest.

**Spec:** `C:/Users/Mainam8888/.codex/attachments/8451a773-42a5-4ea0-8d91-791a180af418/Pasted text.txt`

## Global Constraints

- Local development only; no Production/TiDB access, commit, push, or deploy.
- Do not change token hashing, expiry, single-use behavior, approval, session epoch, recovery, audit, or bootstrap identity.
- Raw action URLs may reach browser state only for verified loopback HTTP delivery while `NODE_ENV !== "production"`.
- Registration approval and email verification remain independent.

## Review Focus

- Production environment must strip a local-looking URL even if one is passed accidentally.
- Resend for a missing/verified account must retain the generic public response and reveal no URL.
- Used and invalid tokens share the required safe message; expired tokens get the distinct expiry message.
- Issuing a replacement verification token invalidates the older same-purpose token only.
- UI must not render raw tokens except inside the local-only link target.

---

### Task 1: Safe local delivery result

**Files:**
- Modify: `src/lib/services/account-email.ts`
- Modify: `src/lib/services/account-recovery.ts`
- Test: `tests/auth-recovery.test.ts`
- Test: `tests/auth-recovery-db.test.ts`

**Interfaces:**
- Produces: `AccountActionRequestResult { developmentActionUrl?: string }` from `requestEmailVerification()`.

- [ ] Add failing tests for development URL exposure, Production stripping, resend replacement, and generic no-account result.
- [ ] Run focused tests and confirm RED.
- [ ] Implement the typed, double-gated local delivery result.
- [ ] Run focused tests and confirm GREEN.

### Task 2: Registration and resend success UX

**Files:**
- Modify: `src/lib/auth/registration.ts`
- Modify: `src/app/register/actions.ts`
- Modify: `src/app/register/register-form.tsx`
- Modify: `src/app/resend-verification/actions.ts`
- Modify: `src/app/resend-verification/resend-verification-form.tsx`
- Test: `tests/register-action-db.test.ts`
- Test: `tests/auth-recovery.test.ts`

**Interfaces:**
- Consumes: `AccountActionRequestResult.developmentActionUrl`.
- Produces: optional `developmentVerificationUrl` in local-only action state.

- [ ] Add failing tests for registration/resend local URL state and Production-safe state.
- [ ] Run focused tests and confirm RED.
- [ ] Implement the exact success copy and local-only buttons/links.
- [ ] Run focused tests and confirm GREEN.

### Task 3: Verification result UX and end-to-end local proof

**Files:**
- Create: `src/lib/auth/email-verification-ui.ts`
- Modify: `src/app/verify-email/actions.ts`
- Modify: `src/app/verify-email/verify-email-form.tsx`
- Test: `tests/auth-recovery.test.ts`
- Test: `tests/auth-recovery-db.test.ts`

**Interfaces:**
- Produces: safe UI error mapping for `EXPIRED_TOKEN` versus invalid/used outcomes.

- [ ] Add failing tests for success, used, expired, and approval independence.
- [ ] Run focused tests and confirm RED.
- [ ] Implement result mapping and required navigation actions.
- [ ] Run focused tests and confirm GREEN.
- [ ] Run lint, typecheck, build, diff/security review, and local disposable-account browser flow.
