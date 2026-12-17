/** Server-side records kept in the configured mppx Store. All values are JSON-safe. */

export type StkRecord = {
  kind: 'stk'
  challengeId: string
  amount: string
  recipient: string
  phone: string
  status: 'pending' | 'paid' | 'failed'
  mpesaReceiptNumber?: string
  reason?: string
  createdAt: number
  /** Last time STK Push Query was called for this payment (throttles polling). */
  lastQueriedAt?: number
  /** Set once a Credential referencing this payment has been redeemed. */
  consumedAt?: number
}

export type SubscriptionRecord = {
  kind: 'subscription'
  ref: string
  challengeId: string
  amount: string
  recipient: string
  periodCount: string
  periodUnit: 'day' | 'week' | 'month'
  phone: string
  /** Sent to Ratiba as AccountReference; comes back as BillRefNumber on renewals. */
  accountReference: string
  status: 'pending' | 'active' | 'failed'
  reason?: string
  createdAt: number
  activatedAt?: number
  /** Access is paid up to this instant (ms). */
  paidThrough?: number
  lastTransactionId?: string
  /** The one identity this subscription is bound to, set when its Credential is redeemed. */
  identity?: string
  expiresAt: number
}

/**
 * Per-Challenge initiation lock.
 * - starting:  a request is calling Daraja right now (lease: may be reclaimed after `leaseMs`).
 * - started:   Daraja accepted; `id` is the CheckoutRequestID or standing-order ref.
 * - uncertain: Daraja timed out or failed with 5xx, so the prompt may or may not have
 *              reached the phone. No new prompt is sent until `until`.
 */
export type InitRecord =
  | { state: 'starting'; startedAt: number }
  | { state: 'started'; id: string; kind: 'stk' | 'subscription' }
  | { state: 'uncertain'; until: number }

/** A paid callback for a payment this server has no record of (needs manual reconciliation). */
export type OrphanRecord = {
  kind: 'orphan'
  checkoutRequestId: string
  amount?: string
  mpesaReceiptNumber?: string
  receivedAt: number
}

export const keys = {
  init: (challengeId: string) => `mpesa:init:${challengeId}`,
  stk: (checkoutRequestId: string) => `mpesa:stk:${checkoutRequestId}`,
  sub: (ref: string) => `mpesa:sub:${ref}`,
  account: (accountReference: string) => `mpesa:acct:${accountReference}`,
  identity: (identity: string) => `mpesa:identity:${identity}`,
  orphan: (checkoutRequestId: string) => `mpesa:orphan:${checkoutRequestId}`,
  usedStk: (checkoutRequestId: string) => `mpesa:used:stk:${checkoutRequestId}`,
  usedSub: (challengeId: string) => `mpesa:used:sub:${challengeId}`,
  usedTrans: (transId: string) => `mpesa:used:trans:${transId}`,
}
