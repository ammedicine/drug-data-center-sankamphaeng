# Admin Email Verification UX Implementation Plan

**Spec:** `docs/AUTH_RECOVERY.md` and the owner-approved bounded task.

## Constraints

- Work in the existing owner-approved dirty `main` worktree and preserve the complete auth-recovery change set.
- Use `users.email_verified_at` directly; do not infer verification from activation, approval, or email presence.
- Keep approval/account status, actions, RBAC, schema, and migration 0015 semantics unchanged.
- Do not push, deploy, or access production systems.

## Task 1: Add independent email-verification presentation

1. Add a focused test that proves verified/unverified labels, independence from account status, responsive table behavior, and unchanged management actions.
2. Run the focused test and observe the expected failure.
3. Extend the existing user-list projection and client DTO with nullable `emailVerifiedAt`.
4. Render a dedicated verification badge beside the existing account-status badge using existing design tokens.
5. Run the focused test and relevant auth/admin tests until green.

## Task 2: Verify and close the local auth-recovery change set

1. Review migration 0015 and verify the local schema/journal without `db:push`.
2. Stop the dev server; run focused tests, lint, typecheck, and production build.
3. Restart the dev server and smoke all auth routes plus `/admin/users`, CSS, and the configured Thai font.
4. Review the final diff, ignored `.env.local`, and tracked files for secret leakage or accidental artifacts.
5. Create one commit: `feat(auth): add email verification and password recovery`.

## Review Focus

- Verification and administrative approval remain visibly and behaviorally independent.
- No mutation is introduced by rendering the list.
- Existing user-management actions and facility isolation remain unchanged.
- No secret, one-time token, local database file, or local environment file enters Git.
