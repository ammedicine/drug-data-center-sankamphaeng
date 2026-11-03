# Real Email Delivery — Local-First Design

## Intent

Add real transactional email delivery for account verification and password reset during Local development, while preserving the existing provider-neutral boundary, localhost-link fallback, token lifecycle, generic public responses, and Production fail-closed behavior.

## Approved approach

Use the official server-side `resend` SDK behind `src/lib/services/account-email.ts`. A small Resend adapter owns the SDK call; account recovery continues to call only the provider-neutral `deliverAccountAction()` boundary.

The alternatives considered were direct REST calls and SMTP. Direct REST would duplicate SDK typing/error mapping, while SMTP would introduce a second transport model not requested by the owner. The official SDK is therefore the narrowest fit for the current Next.js App Router architecture.

## Configuration and selection

- Reuse `AUTH_PUBLIC_BASE_URL`; do not introduce `APP_BASE_URL`.
- Add `RESEND_API_KEY` and `EMAIL_FROM` names to `.env.example` with empty placeholders only.
- Local with `RESEND_API_KEY`: require `EMAIL_FROM` and send through Resend.
- Local without `RESEND_API_KEY`: retain the existing loopback-only development-link delivery.
- Production: require `RESEND_API_KEY`, `EMAIL_FROM`, and a trusted HTTPS `AUTH_PUBLIC_BASE_URL`; otherwise fail closed.
- Raw action URLs may be returned to the browser only for the loopback Local fallback. Resend delivery never returns a raw action URL to the browser.

## Messages

Both messages contain a Thai subject, concise explanation, action link/button, expiry notice, and ignore-if-unrequested warning. They contain no password, password hash, token hash, internal user/facility ID, credential, or patient data.

## Failures and diagnostics

Provider errors are converted to a safe server-side delivery error. Public registration/resend/forgot-password behavior remains generic where enumeration matters. Diagnostics may include provider name, purpose, masked recipient, and a safe error category, but never the API key, raw token, action URL, or provider response body.

Token issuance remains unchanged: a delivery failure neither verifies email nor consumes a reset/verification token. A later resend issues a new same-purpose token and terminally supersedes the previous eligible token under the existing transaction.

## Local credential boundary

Only `.env.local` may receive the owner's real Resend values. It must remain gitignored and continue pointing to `127.0.0.1:3306/sdc_fleet_central`. If a real key, permitted sender, or owner-controlled test inbox is unavailable, implementation and automated verification may complete, but real-email E2E remains blocked without fabricated substitutes.

## Out of scope

No Production/Vercel configuration, TiDB access, migration, schema change, bootstrap-account mutation, commit, push, deploy, bulk email, or use of staff/patient addresses.
