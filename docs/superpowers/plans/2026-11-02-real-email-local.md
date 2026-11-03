# Real Email Local Integration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Send verification and password-reset emails through Resend during Local testing without weakening the existing fallback or Production security.

**Architecture:** Keep `deliverAccountAction()` as the sole account-delivery boundary. Add a focused Resend adapter and deterministic templates, select Resend from server-only environment configuration, and return browser-visible action URLs only from the existing loopback fallback.

**Tech Stack:** Next.js 15 App Router, TypeScript, official `resend` SDK, Vitest.

**Spec:** `docs/superpowers/specs/2026-11-02-real-email-local-design.md`

## Global Constraints

- Local database must remain `127.0.0.1:3306/sdc_fleet_central`; never access TiDB or JHCISDB.
- Never print, log, diff, commit, or expose `RESEND_API_KEY` to client code.
- Keep `.env.local` gitignored and modify only the three approved email/base-URL entries.
- Preserve token hashing, expiry, single-use behavior, purpose isolation, admin approval, session epoch, audit behavior, bootstrap compatibility, and generic enumeration-safe responses.
- No migration, commit, push, deploy, Vercel configuration, or Production access.
- Do not run `next build` concurrently with `next dev`.

## Review Focus

- Partial provider configuration: a present key without sender must fail safely rather than fall back or call Resend incorrectly.
- Base URL trust: Production must reject loopback, HTTP, missing, and malformed base URLs; Local fallback must reject non-loopback URLs.
- Provider failures: UI stays generic and diagnostics contain no raw token/action URL/API key/provider response body.
- Provider delivery mode: successful Resend delivery must not return `developmentActionUrl` even in Local development.
- Template injection: recipient-controlled values are not interpolated into HTML; action URLs are built only from trusted base URL plus URL-encoded token.

---

### Task 1: Resend adapter, templates, and explicit delivery selection

**Files:**
- Create: `src/lib/services/account-email-resend.ts`
- Modify: `src/lib/services/account-email.ts`
- Modify: `src/lib/services/account-recovery.ts`
- Modify: `package.json`
- Modify: `package-lock.json`
- Test: `tests/auth-email-delivery.test.ts`
- Test: `tests/auth-recovery.test.ts`

**Interfaces:**
- Produces: `sendAccountEmailWithResend(message, config, client?) -> Promise<{ messageId: string }>`.
- Produces: deterministic verification/reset message objects containing `to`, `from`, `subject`, `html`, and `text`.
- Produces: `AccountActionDelivery` union with `LOCAL_DEVELOPMENT` and `RESEND` modes.
- Preserves: `deliverAccountAction(input)` and `developmentAccountActionResult(delivery, nodeEnv)` as the service boundary consumed by account recovery.

- [ ] **Step 1: Add failing provider-selection and template tests**

Cover Local fallback without key, Local Resend with complete config, key-without-sender failure, Production missing-config failure, trusted Local/Production base URLs, exact verification/reset subjects and safety copy, and absence of passwords/hashes/internal IDs.

- [ ] **Step 2: Run RED tests**

Run: `npm test -- --run tests/auth-email-delivery.test.ts tests/auth-recovery.test.ts`

Expected: FAIL because Resend mode, adapter, and templates do not exist.

- [ ] **Step 3: Add the official SDK and implement the minimal adapter/templates**

Run: `npm install resend`

Implement the adapter server-side only. Treat SDK `{ error }` or a thrown call as a safe `AccountEmailDeliveryError`; never serialize provider error details into public state or safe logs.

- [ ] **Step 4: Implement explicit selection behind `deliverAccountAction()`**

Use `RESEND_API_KEY`, `EMAIL_FROM`, and `AUTH_PUBLIC_BASE_URL`. Keep the loopback fallback only when Local has no key. Ensure `developmentAccountActionResult()` returns a URL only for `LOCAL_DEVELOPMENT`.

- [ ] **Step 5: Run GREEN tests**

Run: `npm test -- --run tests/auth-email-delivery.test.ts tests/auth-recovery.test.ts tests/auth-recovery-db.test.ts tests/register-action-db.test.ts`

Expected: all selected tests PASS and disposable DB fixtures clean themselves.

### Task 2: Configuration contract, security review, and Local real-email E2E

**Files:**
- Modify: `.env.example`
- Modify: `docs/AUTH_RECOVERY.md`
- Local-only, ignored: `.env.local`
- Test: `tests/auth-email-delivery.test.ts`

**Interfaces:**
- Consumes: Task 1 delivery modes and Resend adapter.
- Produces: documented Local/Production configuration contract and verified Local real-email flow when owner credentials/inbox exist.

- [ ] **Step 1: Extend failing configuration/error tests**

Cover Production no raw URL, adapter payload mapping, provider returned-error and thrown-error handling, and safe error fields. The external SDK client is the only mocked boundary; assertions target the real adapter result/error and real delivery selection.

- [ ] **Step 2: Run RED tests and implement only missing behavior**

Run: `npm test -- --run tests/auth-email-delivery.test.ts`

Expected: new cases FAIL first, then PASS after the minimal implementation.

- [ ] **Step 3: Document placeholder configuration**

Add empty `RESEND_API_KEY`, `EMAIL_FROM`, and `AUTH_PUBLIC_BASE_URL=http://127.0.0.1:3000` examples. Document provider selection, fallback, Production fail-closed behavior, and secret-handling constraints.

- [ ] **Step 4: Check the credential boundary without revealing values**

Verify `.env.local` is ignored, database host/name are exact, and report only PRESENT/MISSING for key and sender. If a real key/sender/test inbox is missing, stop the real-email portion here with the mandated blocker; never fabricate values.

- [ ] **Step 5: Configure approved Local values and restart dev safely**

Stop `next dev`, update only the approved `.env.local` entries without printing them, restart `npm run dev`, and verify CSS plus HTTP 200 for `/register`, `/resend-verification`, and `/forgot-password`.

- [ ] **Step 6: Run the disposable real-email E2E**

With an owner-controlled test inbox, verify registration delivery/arrival, resend supersession, email verification without auto-approval, separate approval, login, forgot-password delivery/arrival, reset, old/new password behavior, and reset-token reuse rejection. Clean only the disposable Local account/tokens/audits using the existing test cleanup design.

- [ ] **Step 7: Final verification and secret review**

Stop `next dev`; run focused auth/email tests, `npm run lint`, `npm run typecheck`, and `npm run build`; then restart `next dev` and recheck CSS/routes. Run `git diff --check`, confirm `.env.local` is ignored, and scan tracked/untracked task files for secret patterns without printing matched secret values.

Expected: all commands PASS, Local server RUNNING, no secret in diff, no Production/TiDB/JHCIS access.

No commit is permitted for either task.
