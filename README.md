# mpesa-mpp

An **M-Pesa payment method for the [Machine Payments Protocol](https://mpp.dev)** (MPP), built on the `mppx` SDK.

| Intent | M-Pesa product | Customer approves | Best for |
| --- | --- | --- | --- |
| `charge` | STK Push (Lipa na M-Pesa Online) | Every payment | One-off purchases, human-supervised agents |
| `subscription` | Ratiba standing order | Once | Agents with recurring API access |

## How it works

M-Pesa can only be debited by the merchant, after the customer enters their PIN. So unlike
crypto methods, the client cannot "pay and bring proof" on its own. Instead:

```
Client                          Your API (mpesa method)                 Safaricom
  │ GET /premium ───────────────►│                                         │
  │◄── 402  WWW-Authenticate: Payment method="mpesa" … initiateUrl ───────│
  │ POST initiateUrl {challenge, phone} ──►│ verify HMAC, STK Push / Ratiba ─►│ 📱 prompt
  │                                        │◄────────── callback (receipt) ──│
  │ GET statusUrl?id=… (poll) ────────────►│ "paid" / "active"               │
  │ GET /premium  Authorization: Payment {checkoutRequestId | standingOrderRef}
  │                                        │ broadcast(): re-check record vs challenge,
  │◄── 200  Payment-Receipt (M-Pesa receipt no.) │ claim it once
```

The server never trusts the client's payload alone: every Credential points at a server-side
record created for *that* Challenge, and the amount, recipient and period are compared again.

## Install

`mpesa-mpp` is not on npm yet. Install it from GitHub (it builds on install), plus `mppx` 0.22.4 or later:

```bash
npm i github:kihuyu/mpesa-mpp mppx
```

Or from a local copy: run `npm install` inside `mpesa-mpp`, then `npm i path/to/mpesa-mpp mppx` in your project.

## Server

```ts
import { Mppx, Store, mpesa } from 'mpesa-mpp/server'

const m = mpesa({
  daraja: { environment: 'sandbox', consumerKey, consumerSecret, shortcode: '174379', passkey },
  store: Store.redis(redis),                    // durable + atomic
  secretKey: process.env.MPP_SECRET_KEY!,       // same as Mppx.create
  publicUrl: 'https://api.example.com',         // must be reachable by Safaricom
  callbackToken: process.env.CALLBACK_TOKEN!,   // secret path segment; callbacks are unsigned
  identify: ({ headers }) => headers.get('x-api-key') ?? undefined, // for subscriptions
})

const mppx = Mppx.create({ methods: [m.charge, m.subscription], secretKey: process.env.MPP_SECRET_KEY! })

async function app(req: Request) {
  const handled = await m.handle(req)          // /mpp/initiate, /mpp/status, /mpp/callback/*
  if (handled) return handled

  const r = await mppx.mpesa.charge({ amount: '10', expires: new Date(Date.now() + 600_000) })(req)
  // or: mppx.mpesa.subscription({ amount: '500', periodCount: '1', periodUnit: 'month' })(req)
  if (r.status === 402) return r.challenge
  return r.withReceipt(Response.json({ data: '…' }))
}
```

Give challenges a generous `expires` (10 minutes in the example): people take time to find their phone.

Routes live under `/mpp` by default (`basePath`). Don't use a path or domain containing "mpesa" or
"safaricom": Daraja rejects callback and confirmation URLs with those words.

## Client / agent

```ts
import { Mppx, mpesa } from 'mpesa-mpp/client'

const { fetch } = Mppx.create({
  methods: [...mpesa({
    phone: '0712345678',
    maxChargeAmount: 50,          // spend caps, checked before anyone is prompted
    maxSubscriptionAmount: 1000,
    onPrompt: ({ message }) => notifyHuman(message),
  })],
  polyfill: false,
})

await fetch('https://api.example.com/premium')
```

## Wire format

**charge request** (`methodDetails` holds the M-Pesa-specific fields):

```json
{ "amount": "10", "currency": "KES", "recipient": "174379",
  "methodDetails": { "initiateUrl": "…/mpp/initiate", "statusUrl": "…/mpp/status", "shortcodeType": "paybill" } }
```

Credential payload: `{ "checkoutRequestId": "ws_CO_…" }`.  Receipt `reference`: the M-Pesa receipt number.

**subscription request**: adds `periodCount`, `periodUnit` (`day` | `week` | `month`) and optional
`subscriptionExpires` (becomes the Ratiba end date). Credential payload: `{ "standingOrderRef": "…" }`.
Receipt carries `subscriptionId`.

Supported periods are exactly what Ratiba offers: 1 day, 1 week, 1, 2, 3, 6 or 12 months.
Anything else is rejected before a Challenge is issued, as the subscription intent requires.

Amounts are whole shillings; `"10.50"` is rejected by the schema.

## Subscriptions in detail

1. First request → 402 → customer approves the Ratiba standing order → Ratiba callback marks it
   `active` and the first period paid → Credential redeemed → subscription bound to the caller's
   identity (from `identify`). A subscription binds to **one** identity: replaying its Credential
   with another API key is refused.
2. Later requests from the same identity are let through by the `authorize` hook while the
   period is paid (plus `gracePeriodMs`, default 1 day). No new prompt.
3. Ratiba collects each renewal into your Paybill. Those arrive on the **C2B confirmation URL**
   (`m.urls.c2bConfirmation`), matched by `BillRefNumber` (the 12-char reference we set as
   `AccountReference`), and extend `paidThrough` by one period. Duplicates, payments to another
   shortcode and underpayments are ignored. A collection that arrives while most of the current
   period is still paid for (such as the first debit landing just after activation) counts as that
   period's payment, not an extra one.
4. If the customer cancels on their phone or a collection fails for low balance, no renewal
   arrives, the period runs out, and the API returns 402 again.

**Register the C2B confirmation URL on your Paybill**, or renewals will never be seen.
Use a Paybill rather than a till for subscriptions: tills don't return an account reference.

### What Ratiba costs your customers

- **A KSh 5 fee on every collection**, on top of normal M-Pesa charges, paid by the customer.
  That's 25% of a KES 20 plan, so prefer weekly or monthly plans of KES 100 or more.
- **Customers must opt in to Ratiba once** (`*334#` → M-PESA Ratiba → Standing Order Opt In, or
  the M-PESA app). A failed standing order's reason includes this hint so agents can relay it.
- A collection that fails for low balance is skipped without penalty (Fuliza may cover it, within
  the customer's limit). Access then lapses at the end of the paid period plus `gracePeriodMs`.

## Reliability and safety behaviour

- **One prompt per Challenge.** Retries of `initiate` return the same payment. If Safaricom times
  out or answers 5xx, the outcome is unknown (a prompt may have been sent), so no new prompt is
  sent for that Challenge for `uncertainWindowMs` (2 min) and the client stops with a clear error
  instead of prompting twice.
- **Lost or late callbacks.** STK Push Query is used after `stkQueryAfterMs` (20 s), at most once per
  `stkQueryIntervalMs` (5 s) per payment however many clients poll. "Still processing" answers
  keep the payment pending. A callback that arrives after the query still adds the receipt number.
- **Orphaned payments.** A paid callback for a payment the server has no record of is kept for 90
  days and logged as `payment.orphaned` (with the receipt number) so you can refund or credit it.
- **Callbacks always get 200**, even when they can't be processed (logged as `callback.error`),
  so Safaricom does not keep resending them.
- **Daraja client.** One OAuth request shared by concurrent callers, a fresh token after a 401,
  a 15 s timeout on every call (`daraja.timeoutMs`), and non-JSON error bodies (e.g. 429s) handled.
- **Logs mask phone numbers** (`25471***678`).

## Before you go to production

- Use a durable, atomic store (`Store.redis`, `Store.upstash`, `Store.cloudflare`). `Store.memory`
  loses payments on restart. Locks and lookups expire on their own; payment and subscription
  records do not yet, so plan a cleanup for very old `mpesa:stk:*` / `mpesa:sub:*` keys.
- Daraja callbacks are unsigned. Keep `callbackToken` secret and consider an allowlist of
  Safaricom's callback IPs at your proxy.
- Confirm in the sandbox, with `npm run sandbox:check -- --ratiba`, the exact shape of the Ratiba
  callback and whether renewals reach your C2B confirmation URL with the original reference.
- Watch for `payment.orphaned`, `c2b.wrong_shortcode`, `c2b.underpaid` and `callback.error` in
  your logs.
- Holding customer balances for other merchants is likely a regulated payment service in Kenya.
  This SDK only collects into your own shortcode.


## Examples

Two runnable services that sell data to AI agents, with no Safaricom account needed to try them:

```bash
npm run example:soko       # crop prices: weekly Ratiba plan, reuse, automatic renewal
npm run example:weather    # forecasts: the agent picks pay-per-call or a weekly plan
```

## Testing with real sandbox credentials

`npm run sandbox:check` tests your Daraja keys step by step (OAuth, a KES 1 STK Push and, with `-- --ratiba`, a standing order) and records Safaricom's raw callbacks. See [SANDBOX.md](./SANDBOX.md).

## Development

```bash
npm install
npm test          # 38 tests: the SDK against a fake Daraja, race-condition regressions, both examples
npm run typecheck
npm run build
```

`examples/server.ts` and `examples/client.ts` are a minimal setup for the real Daraja sandbox
(you'll need a public tunnel such as ngrok for callbacks).

See [SPEC.md](./SPEC.md) for the method specification and [CHANGELOG.md](./CHANGELOG.md) for changes.
