# Payment method: `mpesa` (draft 01)

Status: draft for discussion. Defines how Safaricom M-Pesa conforms to the MPP core
("Payment" HTTP authentication scheme) for the `charge` and `subscription` intents.

## 1. Overview

M-Pesa is a mobile-money rail where debits are initiated by a merchant and approved by the
customer with a PIN on their handset. A client therefore cannot construct a payment proof by
itself. This method adds a short, server-hosted *initiation* step between the Challenge and the
Credential:

1. Server issues a Challenge with `method="mpesa"` whose `methodDetails` carries `initiateUrl`
   and `statusUrl`.
2. Client POSTs `{ challenge, phone }` to `initiateUrl`. `challenge` is the serialized Challenge.
3. Server MUST verify the Challenge was issued by itself (HMAC-bound id) and has not expired,
   then initiates the M-Pesa operation using only Challenge fields for amount and recipient.
   It MUST initiate at most one operation per Challenge id.
4. Client polls `statusUrl?id=<id>` until the status is terminal.
5. Client sends a Credential whose payload references the server-side operation.

## 2. Common request fields

| Field | Type | Notes |
| --- | --- | --- |
| `amount` | string | Whole Kenyan shillings, `^[1-9][0-9]*$`. Fractional amounts MUST be rejected. |
| `currency` | string | MUST be `"KES"`. |
| `recipient` | string | Receiving Paybill or till number. |
| `methodDetails.initiateUrl` | string | HTTPS URL for step 2. |
| `methodDetails.statusUrl` | string | HTTPS URL for step 4. |
| `methodDetails.shortcodeType` | `"paybill"` \| `"till"` | Optional, default `"paybill"`. |

Initiate response: `200 { id, kind, status: "pending", message }`. Repeated requests after it
started MUST return the same `id` and MUST NOT prompt the customer again.

- `409 { error: "in_progress", retryAfter }` while another request for the same Challenge is
  talking to Safaricom. Clients MAY retry after `retryAfter` seconds.
- `503 { error: "outcome_unknown", retryAfter }` when Safaricom timed out or failed with a 5xx, so
  a prompt may or may not have been sent. The server MUST NOT send a new prompt for that Challenge
  until the prompt could no longer be approved (RECOMMENDED: 2 minutes). Clients SHOULD NOT retry
  the same Challenge automatically, because that could prompt the customer twice.

The initiate, status and callback URLs SHOULD NOT contain "mpesa" or "safaricom": Daraja
rejects callback and confirmation URLs with those words. This implementation uses `/mpp`.

Status response: `{ id, kind, status, reference?, reason? }` where `status` is `pending`, `paid`
(charge), `active` (subscription) or `failed`.

## 3. Intent `charge`

Settlement: STK Push (`CustomerPayBillOnline` / `CustomerBuyGoodsOnline`).

Credential payload: `{ "checkoutRequestId": string }`.

Verification. The server MUST:

- find the operation by `checkoutRequestId` and check it was initiated for this Challenge id;
- check the confirmed amount equals `request.amount` and the recipient equals `request.recipient`;
- check the operation succeeded (callback `ResultCode = 0`, or STK Push Query `ResultCode = "0"`).
  Query answers meaning "still processing" (an HTTP error with `errorCode 500.001.1001`, or
  `ResultCode "4999"`) MUST be treated as pending, not as failure;
- atomically mark the operation as redeemed and reject any later Credential referencing it.

Receipt: `reference` is the M-Pesa receipt number (e.g. `QK1ABCDEF`), or the `CheckoutRequestID`
when only STK Push Query confirmed the payment. A callback that arrives after STK Push Query
confirmed the payment SHOULD still record its receipt number.

A successful callback for an operation the server has no record of (for example after an
`outcome_unknown` initiation) MUST be kept for reconciliation, not discarded.

## 4. Intent `subscription`

Settlement: M-Pesa Ratiba standing order.

Additional request fields follow the MPP subscription intent: `periodCount`, `periodUnit`,
`subscriptionExpires` (optional, maps to Ratiba `EndDate`), `externalId` (optional).

Period mapping (anything else MUST be rejected):

| periodCount × periodUnit | Ratiba Frequency |
| --- | --- |
| 1 day | 2 (Daily) |
| 1 week | 3 (Weekly) |
| 1 month | 4 (Monthly) |
| 2 month | 5 (Bi-Monthly) |
| 3 month | 6 (Quarterly) |
| 6 month | 7 (Half Year) |
| 12 month | 8 (Yearly) |

Credential payload: `{ "standingOrderRef": string }`, a server-issued reference that is also used
as the Ratiba `AccountReference` (≤ 12 alphanumerics).

Activation. The server MUST check the standing order was created for this Challenge id with the
same amount, recipient and period, and that the Ratiba result indicates success with a non-zero
`TransactionID`. Activation pays the first billing period.

Renewal. Ratiba collections are observed as C2B confirmations whose `BillRefNumber` (trimmed,
case-insensitive) equals the `standingOrderRef`. A distinct `TransID` with `TransAmount ≥ amount`
paid to the subscription's `recipient` extends access by one billing period, but only in the
renewal window: when less than half of the current period remains paid. A collection that arrives
earlier (such as the first debit landing just after activation) pays for the current period and
MUST NOT extend access. Duplicate `TransID`s MUST be ignored.

Reuse. Per the subscription intent, a `subscriptionId` alone does not grant access. The server
binds the subscription to exactly one application identity, atomically, when its Credential is
first redeemed, and uses that identity to select it later. A Credential presented with a different
identity, or without one where the server requires identities, MUST be refused. Without identities,
a subscription Credential MUST be accepted at most once.

Customer setup and cost. Customers must opt in to Ratiba once before a standing order can be
created; a failure SHOULD tell the client so. Safaricom charges the customer KSh 5 per collection on
top of normal tariffs, so servers SHOULD avoid low-value daily plans.

Cancellation. Customers cancel through M-Pesa. Servers learn of it when a renewal fails to
arrive; access lapses at the end of the paid period plus a grace period.

## 5. Security considerations

- Daraja callbacks are not signed. Callback endpoints SHOULD use an unguessable path and MAY
  restrict source IPs. Servers MUST NOT grant access on a callback alone; the Credential checks in
  §3 and §4 are authoritative.
- Clients SHOULD enforce local spend caps before calling `initiateUrl`, because initiation
  causes a real prompt on a person's phone.
- `methodDetails` MUST NOT contain Daraja credentials, passkeys or tokens.
- Phone numbers are personal data. Servers SHOULD store them only as long as needed and SHOULD
  mask them in logs.
- Servers SHOULD acknowledge every callback with HTTP 200, including ones they cannot process, and
  log the failure, so Safaricom does not keep resending it.
