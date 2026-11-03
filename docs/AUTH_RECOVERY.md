# Account Verification and Password Recovery

This document defines the local-first account verification and password recovery contract. It supplements `PROJECT_SPEC.md` and the shared security/database documentation; it does not change facility isolation, administrative approval, or login eligibility.

## Persistence

Migration `0015_auth_recovery` is additive. It adds nullable `users.email_verified_at` and an `account_tokens` table with only `id`, `user_id`, `purpose`, `token_hash`, `expires_at`, `used_at`, and `created_at`.

Token purposes are `EMAIL_VERIFY` and `PASSWORD_RESET`. Raw tokens are never stored. `used_at IS NULL` means a token may be eligible after purpose and expiry checks. `used_at IS NOT NULL` is terminal and can mean either consumed or superseded; audit history records which operation occurred. Issuing a token atomically invalidates only active tokens for the same user and purpose before inserting the replacement.

## Transactions

Email verification atomically validates the token, sets `users.email_verified_at`, consumes the token, and writes the audit event. It does not activate or approve the user.

Password reset atomically validates the token and password policy, updates the password hash and `session_epoch`, consumes the selected token, invalidates other active password-reset tokens for that user, and writes the audit event. Wrong-purpose, expired, used, or malformed tokens fail closed.

## Registration and delivery

Registration requires a normalized real email address and rejects `.local` addresses. It no longer synthesizes an email from username or facility code. Registration remains inactive pending administrative approval; verification and approval are independent.

Delivery is provider-neutral. `deliverAccountAction()` selects the transport from server-only configuration:

- Local development with `RESEND_API_KEY` and `EMAIL_FROM` sends through the Resend adapter.
- Local development without `RESEND_API_KEY` retains the loopback development-link fallback and may print a localhost action URL with a masked recipient to the server console.
- Production requires `RESEND_API_KEY`, `EMAIL_FROM`, and a trusted HTTPS `AUTH_PUBLIC_BASE_URL`; incomplete or unsafe configuration fails closed.

`AUTH_PUBLIC_BASE_URL` is the only trusted origin for verification and reset links. It is never derived from an incoming Host header. Resend delivery does not return a raw action URL to the browser, including in Local development. Passwords, password hashes, token hashes, credentials, internal user/facility IDs, patient data, and provider error bodies are never emailed or logged.

Real secret values belong only in the ignored Local `.env.local` or a separately approved Production secret store. `.env.example` contains names/placeholders only.

## Compatibility and safety

Existing users, including the bootstrap/development account, may continue to log in when `email_verified_at` is null. Administrative password reset retains its existing RBAC and facility-scope behavior. Recovery responses do not reveal whether an account exists. Rate limiting applies to issue and consume paths.
