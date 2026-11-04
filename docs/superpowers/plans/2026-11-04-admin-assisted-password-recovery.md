# Admin-Assisted Temporary Password Recovery Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a system-generated, one-time administrative temporary-password flow that forces the user to set a permanent password before accessing normal application pages.

**Architecture:** Extend `users` with one additive boolean, issue temporary passwords through a transaction-backed service that reuses current RBAC, bcrypt, audit, and `session_epoch`, and expose the plaintext only in the immediate server-action response. Re-read the forced-change flag in the existing server-side session guard; a dedicated authenticated change route clears the flag, rotates the password and epoch atomically, then requires a clean login.

**Tech Stack:** Next.js App Router server actions, TypeScript, Drizzle ORM/MySQL, bcryptjs, Vitest, Tailwind UI.

**Spec:** Owner-approved “IMPLEMENT — ADMIN-ASSISTED TEMPORARY PASSWORD RECOVERY” request; existing contracts in `docs/AUTH_RECOVERY.md` and `docs/SECURITY.md`.

## Global Constraints

- Migration `0016` is additive only and applies locally only to `127.0.0.1:3306/sdc_fleet_central`.
- Preserve email verification and password-reset infrastructure; Production primary recovery becomes admin-assisted until a verified sender exists.
- Never store or log the plaintext temporary password; show it once in the immediate admin response.
- Preserve current SUPER_ADMIN/FACILITY_ADMIN scope and never trust frontend facility identity.
- Do not touch Production, TiDB Production, Vercel, Agent, sync, Git remote, or deployment state.
- Produce one bounded commit only after all required verification passes.

## Review Focus

- A forced-change user cannot reach pages or server actions outside change-password/logout.
- Facility administrators cannot issue credentials outside their own facility or for district-wide roles.
- Transaction failure cannot leave password, flag, epoch, and audit out of sync.
- Plaintext temporary credentials never enter persistent storage, audit metadata, URLs, browser storage, or logs.
- Epoch rotation invalidates prior sessions after both administrative issuance and permanent change.

---

### Task 1: Add the forced-change persistence contract

**Files:**
- Modify: `src/lib/db/schema.ts`
- Create: `drizzle/0016_admin_temporary_password.sql`
- Modify: `drizzle/meta/_journal.json`
- Create: `drizzle/meta/0016_snapshot.json`
- Test: `tests/admin-temporary-password.test.ts`

**Interfaces:**
- Produces: `users.mustChangePassword: boolean`, default `false`.

- [ ] Write a failing schema/migration test for the additive boolean and default.
- [ ] Run the focused test and confirm it fails for the missing field/migration.
- [ ] Add the schema field and generate migration `0016` through the existing Drizzle workflow.
- [ ] Re-run the focused test and confirm it passes.

### Task 2: Implement atomic administrative issuance

**Files:**
- Create: `src/lib/services/admin-temporary-password.ts`
- Modify: `src/lib/services/audit.ts`
- Modify: `src/app/(app)/admin/actions.ts`
- Test: `tests/admin-temporary-password.test.ts`
- Test: `tests/admin-temporary-password-db.test.ts`

**Interfaces:**
- Produces: `generateTemporaryPassword(): string` and `adminTemporaryPasswordService.issue(...)` returning `{ temporaryPassword: string }` only to the caller.
- Consumes: current password strength/hash helpers, current user-scope rules, `session_epoch`, and audit conventions.

- [ ] Write failing tests for secure generation, authorization/scope, atomic update/audit, epoch rotation, no secret persistence, and no ordinary edit-path password reset.
- [ ] Run them and verify expected failures.
- [ ] Implement the transaction-backed service and thin server action.
- [ ] Run focused unit and DB tests to green.

### Task 3: Enforce and complete permanent password change server-side

**Files:**
- Modify: `src/lib/auth/session-guard.ts`
- Modify: `src/lib/auth/rbac.ts`
- Modify: `src/app/login/actions.ts`
- Modify: `src/middleware.ts`
- Create: `src/app/change-password/page.tsx`
- Create: `src/app/change-password/change-password-form.tsx`
- Create: `src/app/change-password/actions.ts`
- Test: `tests/forced-password-change.test.ts`
- Test: `tests/admin-temporary-password-db.test.ts`

**Interfaces:**
- Produces: session checks that expose `mustChangePassword`, normal guards that fail/redirect closed, and a dedicated guard/action for completing the change.

- [ ] Write failing guard, login redirect, route-access, atomic change, epoch, and old/temp/new password tests.
- [ ] Run them and verify expected failures.
- [ ] Implement the server-enforced guard and authenticated change flow with clean re-login after epoch rotation.
- [ ] Run focused tests to green.

### Task 4: Add bounded admin and recovery UX

**Files:**
- Modify: `src/lib/services/facilities.ts`
- Modify: `src/app/(app)/admin/users/page.tsx`
- Modify: `src/app/(app)/admin/users/user-manager.tsx`
- Modify: `src/app/forgot-password/page.tsx`
- Modify: `src/app/forgot-password/forgot-password-form.tsx`
- Test: `tests/admin-temporary-password-ui.test.ts`
- Test: `tests/auth-recovery.test.ts`

**Interfaces:**
- Consumes: one-time `temporaryPassword` action response and `mustChangePassword` list status.

- [ ] Write failing UI contract tests for the one-time modal, badge, removed admin-chosen reset field, and primary contact-admin recovery copy.
- [ ] Run them and verify expected failures.
- [ ] Implement the smallest existing-surface UI while retaining future email recovery code off the primary path.
- [ ] Run focused UI and auth regression tests to green.

### Task 5: Apply locally, document, and verify end to end

**Files:**
- Modify: `docs/AUTH_RECOVERY.md`
- Modify: `docs/SECURITY.md`

**Interfaces:**
- Consumes all preceding tasks.

- [ ] Verify local target and journal, then apply only pending migrations with the repository runner.
- [ ] Verify `0016`, default-false existing users, and absence of unrelated schema drift.
- [ ] Run disposable-account Local E2E without the bootstrap account and verify the audit trail.
- [ ] Update shared auth/security documentation without secrets.
- [ ] Run focused tests, auth regression, lint, typecheck, production build, restart local server, and smoke routes/CSS.
- [ ] Review final diff and secret scan; commit once as `feat(auth): add admin-assisted temporary password recovery` if clean.
