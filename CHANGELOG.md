# Changelog

## 0.2.0 (2026-12-08)

Hardening after an external review. Every fix has a regression test in `test/audit.test.ts`.

### Breaking

- **Default route prefix is now `/mpp`** (was `/mpesa`). Daraja rejects callback and C2B
  confirmation URLs containing "mpesa" or "safaricom". If you registered a C2B confirmation URL,
  register `m.urls.c2bConfirmation` again, or pass `basePath: '/mpesa'` to keep the old routes.
- **Requires `mppx` 0.22.4 or later** (for store TTLs and the replay error types).
- **Subscriptions bind to one identity.** With `identify` configured, a subscription Credential is
  refused when the request has no identity, or when the subscription is already bound to another.

### Fixed

- A Daraja timeout or 5xx on STK Push no longer frees the Challenge for a second prompt. It is
  marked `outcome_unknown` for `uncertainWindowMs` (2 min); the client stops instead of retrying.
- A lock left by a request that crashed mid-call is reclaimed after the same window (it used to
  answer `409` for the life of the Challenge).
- A late STK callback now adds its receipt number after STK Push Query already marked the payment
  paid, and is still checked for an amount mismatch.
- STK Push Query "still processing" answers (`ResultCode 4999`) keep the payment pending instead of
  failing it.
- STK Push Query runs at most once per `stkQueryIntervalMs` (5 s) per payment, however many clients
  poll, including concurrent polls in the same millisecond.
- A C2B confirmation that arrives while most of the period is paid (e.g. the first Ratiba debit
  after activation) no longer adds a free period. Confirmations to another shortcode are ignored;
  `BillRefNumber` is matched trimmed and case-insensitively.
- A paid STK callback that arrives before the server stored the payment is adopted; one for an
  unknown payment is kept for 90 days and logged as `payment.orphaned`.
- Callback errors are acknowledged with 200 (and logged) instead of 400.
- Daraja client: concurrent callers share one OAuth request; a 401 refreshes the token and retries
  once; every call times out after 15 s (`daraja.timeoutMs`); non-JSON error bodies (429s) handled.
- Client: waits and retries when the server says another request is in progress; tolerates dropped
  status polls.

### Added

- Phone numbers are masked in all log data; `maskPhone` is exported.
- Ratiba failure reasons include the opt-in hint (`*334#` → M-PESA Ratiba → Standing Order Opt In).
- Locks, identity and account lookups, and orphan records expire on their own.
- Config: `stkQueryIntervalMs`, `uncertainWindowMs`, `daraja.timeoutMs`.
- Docs: Ratiba costs (KSh 5 per collection) and opt-in; reliability behaviour; SANDBOX.md and
  SPEC.md (draft 01).

### Examples

- Mvua's plan is now KES 100/week instead of KES 20/day: Ratiba's KSh 5 fee was 25% of the daily plan.

## 0.1.0 (2026-10-11)

First version: `charge` (STK Push) and `subscription` (Ratiba) intents, examples, sandbox check.
