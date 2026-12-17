import { randomBytes } from 'node:crypto'
import { Challenge, Errors, Method, Receipt, Store } from 'mppx'
import * as Methods from '../Methods.js'
import { Daraja, type DarajaConfig, DarajaError, maskPhone, normalizePhone } from '../daraja/Daraja.js'
import { parseC2BConfirmation, parseRatibaCallback, parseStkCallback } from '../daraja/Callbacks.js'
import { type InitRecord, keys, type OrphanRecord, type StkRecord, type SubscriptionRecord } from './State.js'

type AnyRecord =
  | StkRecord
  | SubscriptionRecord
  | InitRecord
  | OrphanRecord
  | { expires: number; type: 'mppx:replay' }
  | string

export type RequestInfo = { headers: Headers; url: URL }

export type MpesaServerConfig = {
  /** Daraja credentials, or a pre-built client. */
  daraja: DarajaConfig | Daraja
  /** Durable atomic store (Store.redis / Store.upstash / Store.cloudflare in production, Store.memory in tests). */
  store: Store.AtomicStore<any>
  /** Same secret passed to `Mppx.create`. Used to verify Challenges at the initiate endpoint. */
  secretKey: string
  /** Public origin Safaricom and clients can reach, e.g. "https://api.example.com". */
  publicUrl: string
  /**
   * Path prefix for the method's routes. @default "/mpp"
   * Avoid "mpesa", "safaricom" and similar words: Daraja rejects callback/confirmation URLs containing them.
   */
  basePath?: string
  /** Unguessable path segment for Daraja callbacks (callbacks are unsigned). At least 16 chars. */
  callbackToken: string
  /** Receiving Paybill/till. @default the Daraja shortcode */
  recipient?: string
  shortcodeType?: 'paybill' | 'till'
  /** AccountReference shown on STK prompts (max 12 chars). @default "MPP" */
  accountReference?: string
  /**
   * Maps a request to a stable customer identity (API key, user id, wallet...).
   * Required for subscriptions: a subscription is bound to the first identity that redeems it,
   * and later requests from that identity are let through without a new payment.
   */
  identify?: (request: RequestInfo) => string | undefined | Promise<string | undefined>
  /** Extra time after a period ends before access lapses (Ratiba runs once a day). @default 1 day */
  gracePeriodMs?: number
  /** Default subscription length when the Challenge has no `subscriptionExpires`. @default 365 days */
  defaultSubscriptionMs?: number
  /** How long a pending STK Push waits for its callback before STK Push Query is used. @default 20s */
  stkQueryAfterMs?: number
  /** Minimum time between two STK Push Query calls for the same payment. @default 5s */
  stkQueryIntervalMs?: number
  /** After a Daraja timeout or 5xx, how long to refuse a new prompt for the same Challenge. @default 2 min */
  uncertainWindowMs?: number
  /** Log hook. Phone numbers in log data are masked. */
  log?: (event: string, data?: Record<string, unknown>) => void
}

const DAY = 24 * 60 * 60 * 1000
const CALLBACK_ACK = { ResultCode: 0, ResultDesc: 'Accepted' }
/** STK Push Query result codes that mean "the customer has not finished yet", not failure. */
const STK_PENDING_CODES = new Set(['4999', '500.001.1001'])

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })
}

function newRef(): string {
  // 12 uppercase alphanumerics: fits Ratiba's AccountReference limit. 256 % 32 = 0, so unbiased.
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  const bytes = randomBytes(12)
  let out = ''
  for (const b of bytes) out += alphabet[b % alphabet.length]
  return out
}

function periodMs(rec: Pick<SubscriptionRecord, 'periodCount' | 'periodUnit'>, from = Date.now()) {
  return Methods.addPeriod(new Date(from), rec.periodCount, rec.periodUnit).getTime() - from
}

/**
 * Creates the server side of the `mpesa` payment method.
 *
 * Returns the two MPP server methods (pass them to `Mppx.create`) and a
 * `handle` function that serves the initiate, status and Daraja callback routes.
 */
export function mpesa(config: MpesaServerConfig) {
  if (config.callbackToken.length < 16) throw new Error('callbackToken must be at least 16 characters')

  const daraja = config.daraja instanceof Daraja ? config.daraja : new Daraja(config.daraja)
  const store = config.store as Store.AtomicStore<Record<string, AnyRecord>>
  const basePath = (config.basePath ?? '/mpp').replace(/\/$/, '')
  const origin = config.publicUrl.replace(/\/$/, '')
  const recipient = config.recipient ?? daraja.config.shortcode
  const shortcodeType = config.shortcodeType ?? 'paybill'
  const grace = config.gracePeriodMs ?? DAY
  const queryAfter = config.stkQueryAfterMs ?? 20_000
  const queryInterval = config.stkQueryIntervalMs ?? 5_000
  const uncertainWindow = config.uncertainWindowMs ?? 2 * 60_000
  const userLog = config.log ?? (() => {})
  const log = (event: string, data?: Record<string, unknown>) => userLog(event, data && maskData(data))

  if (/m-?pesa|safaricom/i.test(`${origin}${basePath}`))
    console.warn(
      `[mpesa-mpp] publicUrl/basePath contains "mpesa" or "safaricom". Daraja rejects such callback URLs; use basePath "/mpp".`,
    )

  const urls = {
    initiate: `${origin}${basePath}/initiate`,
    status: `${origin}${basePath}/status`,
    stkCallback: `${origin}${basePath}/callback/stk/${config.callbackToken}`,
    ratibaCallback: `${origin}${basePath}/callback/ratiba/${config.callbackToken}`,
    c2bConfirmation: `${origin}${basePath}/callback/c2b/${config.callbackToken}`,
  }

  const methodDetails = { initiateUrl: urls.initiate, statusUrl: urls.status, shortcodeType }
  type Defaults = { currency: 'KES'; recipient: string; methodDetails: typeof methodDetails }
  const defaults: Defaults = { currency: 'KES', recipient, methodDetails }

  const get = async <T>(key: string) => (await store.get(key)) as T | null
  const put = (key: string, value: AnyRecord, ttlMs?: number) =>
    store.put(key, value, ttlMs && ttlMs > 0 ? { ttlMs } : undefined)

  /** Atomically mutates a record; returns the updated value (or null if missing). */
  const mutate = <T extends AnyRecord>(key: string, fn: (current: T) => T | undefined) =>
    store.update(key, (current) => {
      if (current === null) return { op: 'noop', result: null }
      const next = fn(current as T)
      return next === undefined ? { op: 'noop', result: current as T } : { op: 'set', value: next, result: next }
    }) as Promise<T | null>

  const fail = (reason: string, retryAfter?: number) => new Errors.VerificationFailedError({ reason, retryAfter })

  // -------------------------------------------------------------------------
  // MPP server methods
  // -------------------------------------------------------------------------

  const charge = Method.toServer<typeof Methods.charge, Defaults>(Methods.charge, {
    defaults,
    async broadcast({ credential }) {
      const { challenge } = credential
      const id = credential.payload.checkoutRequestId
      let rec = await get<StkRecord>(keys.stk(id))
      if (!rec || rec.kind !== 'stk') throw fail('Unknown M-Pesa payment')
      if (rec.challengeId !== challenge.id) throw fail('M-Pesa payment was made for a different challenge')
      if (rec.amount !== challenge.request.amount) throw fail('M-Pesa amount does not match the challenge')
      if (rec.recipient !== challenge.request.recipient) throw fail('M-Pesa recipient does not match the challenge')
      if (rec.status === 'pending') rec = (await refreshStk(id, { force: true })) ?? rec
      if (rec.status === 'pending') throw fail('M-Pesa payment still pending', 3)
      if (rec.status !== 'paid') throw fail(`M-Pesa payment not completed: ${rec.reason ?? rec.status}`)

      const claimed = await Store.tryClaim(store, keys.usedStk(id), Date.now() + 90 * DAY)
      if (!claimed) throw new Errors.CredentialReplayedError({ reason: 'M-Pesa payment has already been redeemed' })
      await mutate<StkRecord>(keys.stk(id), (r) => ({ ...r, consumedAt: Date.now() }))

      return Receipt.from({
        method: Methods.METHOD_NAME,
        reference: rec.mpesaReceiptNumber ?? id,
        status: 'success',
        timestamp: new Date().toISOString(),
        ...(challenge.request.externalId ? { externalId: challenge.request.externalId } : {}),
      })
    },
  })

  const subscription = Method.toServer<typeof Methods.subscription, Defaults>(Methods.subscription, {
    defaults,
    async request({ request }) {
      // Reject periods Ratiba cannot represent before a Challenge is ever issued.
      Methods.toRatibaFrequency(request.periodCount, request.periodUnit)
      return request
    },
    async authorize({ input, request }) {
      if (!config.identify) return undefined
      const identity = await config.identify({ headers: input.headers, url: new URL(input.url) })
      if (!identity) return undefined
      const ref = await get<string>(keys.identity(identity))
      if (!ref) return undefined
      const rec = await get<SubscriptionRecord>(keys.sub(ref))
      if (!rec || rec.identity !== identity || !isActive(rec)) return undefined
      if (
        rec.amount !== request.amount ||
        rec.periodCount !== request.periodCount ||
        rec.periodUnit !== request.periodUnit ||
        rec.recipient !== request.recipient
      )
        return undefined
      return { receipt: subscriptionReceipt(rec, request.externalId) }
    },
    async broadcast({ credential, envelope }) {
      const { challenge } = credential
      const ref = credential.payload.standingOrderRef
      const rec = await get<SubscriptionRecord>(keys.sub(ref))
      if (!rec || rec.kind !== 'subscription') throw fail('Unknown M-Pesa standing order')
      if (rec.challengeId !== challenge.id) throw fail('Standing order was created for a different challenge')
      const r = challenge.request
      if (
        rec.amount !== r.amount ||
        rec.periodCount !== r.periodCount ||
        rec.periodUnit !== r.periodUnit ||
        rec.recipient !== r.recipient
      )
        throw fail('Standing order terms do not match the challenge')
      if (rec.status === 'pending') throw fail('Standing order still waiting for approval', 3)
      if (!isActive(rec)) throw fail(`Standing order not active: ${rec.reason ?? rec.status}`)

      // A subscription is bound to exactly one identity, by the first redemption.
      const identity =
        config.identify && envelope?.capturedRequest
          ? await config.identify({ headers: envelope.capturedRequest.headers, url: envelope.capturedRequest.url })
          : undefined
      if (config.identify && !identity)
        throw fail('This subscription needs an identity (for example an API key header) to be redeemed')

      if (identity) {
        const bound = await mutate<SubscriptionRecord>(keys.sub(ref), (s) => (s.identity ? undefined : { ...s, identity }))
        if (bound?.identity !== identity)
          throw new Errors.CredentialReplayedError({ reason: 'Standing order is already bound to another identity' })
        await put(keys.identity(identity), ref, rec.expiresAt + 30 * DAY - Date.now())
      } else if (!(await Store.tryClaim(store, keys.usedSub(challenge.id), Date.now() + 2 * DAY))) {
        // Without `identify`, a credential can still only be redeemed once.
        throw new Errors.CredentialReplayedError({ reason: 'Standing order credential has already been redeemed' })
      }
      return subscriptionReceipt(rec, r.externalId)
    },
  })

  function isActive(rec: SubscriptionRecord, now = Date.now()) {
    return rec.status === 'active' && rec.paidThrough !== undefined && rec.paidThrough + grace > now && rec.expiresAt > now
  }

  function subscriptionReceipt(rec: SubscriptionRecord, externalId?: string) {
    return Receipt.from({
      method: Methods.METHOD_NAME,
      reference: rec.lastTransactionId ?? rec.ref,
      subscriptionId: rec.ref,
      status: 'success',
      timestamp: new Date().toISOString(),
      ...(externalId ? { externalId } : {}),
    })
  }

  /**
   * Falls back to STK Push Query when the callback is late. Throttled per payment, so
   * many pollers cause at most one query every `stkQueryIntervalMs`.
   */
  async function refreshStk(id: string, options: { force?: boolean } = {}): Promise<StkRecord | null> {
    const now = Date.now()
    let claimed = false
    const slot = await mutate<StkRecord>(keys.stk(id), (r) => {
      claimed = false // the store may run this more than once
      if (r.status !== 'pending') return undefined
      if (!options.force && r.lastQueriedAt !== undefined && now - r.lastQueriedAt < queryInterval) return undefined
      claimed = true
      return { ...r, lastQueriedAt: now }
    })
    if (!slot || !claimed) return slot

    let result
    try {
      result = await daraja.stkQuery(id)
    } catch (error) {
      // Daraja answers "still processing" with an HTTP error; treat as pending.
      log('stk.query.pending', { id, error: String(error) })
      return null
    }
    const code = result.ResultCode
    if (code === undefined || STK_PENDING_CODES.has(code)) return null
    return mutate<StkRecord>(keys.stk(id), (r) => {
      if (r.status !== 'pending') return undefined
      return code === '0'
        ? { ...r, status: 'paid' }
        : { ...r, status: 'failed', reason: result.ResultDesc ?? `ResultCode ${code}` }
    })
  }

  // -------------------------------------------------------------------------
  // HTTP routes
  // -------------------------------------------------------------------------

  async function initiate(req: Request): Promise<Response> {
    let body: { challenge?: string; phone?: string }
    try {
      body = (await req.json()) as typeof body
    } catch {
      return json({ error: 'invalid_json' }, 400)
    }
    if (!body.challenge || !body.phone) return json({ error: 'challenge and phone are required' }, 400)

    let phone: string
    try {
      phone = normalizePhone(body.phone)
    } catch (e) {
      return json({ error: 'invalid_phone', message: (e as Error).message }, 400)
    }

    let challenge: Challenge.Challenge
    try {
      challenge = Challenge.deserialize(body.challenge)
    } catch {
      return json({ error: 'invalid_challenge' }, 400)
    }
    if (!Challenge.verify(challenge, { secretKey: config.secretKey }))
      return json({ error: 'challenge_not_issued_here' }, 400)
    if (challenge.method !== Methods.METHOD_NAME) return json({ error: 'wrong_method' }, 400)
    if (challenge.expires && Date.parse(challenge.expires) < Date.now()) return json({ error: 'challenge_expired' }, 400)
    if (challenge.intent !== 'charge' && challenge.intent !== 'subscription') return json({ error: 'unsupported_intent' }, 400)

    const lockTtl = challenge.expires ? Math.max(Date.parse(challenge.expires) - Date.now(), 0) + DAY : 2 * DAY

    // Idempotency: one STK Push / standing order per Challenge.
    type Lock = { won: true } | { won: false; existing: InitRecord }
    const now = Date.now()
    const lock = await store.update<string, Lock>(keys.init(challenge.id), (current) => {
      const c = current as InitRecord | null
      const reclaimable =
        c === null ||
        // A request that died mid-call (lease long past the prompt's own timeout).
        (c.state === 'starting' && now - c.startedAt > uncertainWindow) ||
        // A Daraja outcome we could not learn, once the phone prompt must have expired.
        (c.state === 'uncertain' && now > c.until)
      return reclaimable
        ? { op: 'set', value: { state: 'starting', startedAt: now }, result: { won: true } }
        : { op: 'noop', result: { won: false, existing: c } }
    })
    if (!lock.won) {
      const existing = lock.existing
      if (existing.state === 'started') return json({ id: existing.id, kind: existing.kind, status: 'pending' })
      const until = existing.state === 'uncertain' ? existing.until : existing.startedAt + uncertainWindow
      const retryAfter = Math.max(1, Math.min(5, Math.ceil((until - Date.now()) / 1000)))
      return json(
        { error: existing.state === 'uncertain' ? 'outcome_unknown' : 'in_progress', retryAfter },
        409,
        { 'retry-after': String(retryAfter) },
      )
    }

    try {
      return challenge.intent === 'charge'
        ? await startCharge(challenge, phone, lockTtl)
        : await startSubscription(challenge, phone, lockTtl)
    } catch (error) {
      // Only a definite rejection (bad request, or Daraja's own refusal) frees the Challenge for a retry.
      // A timeout or 5xx may still have put a prompt on the customer's phone: wait it out.
      const definite = error instanceof DarajaError && error.status !== undefined && error.status < 500
      const rejected = error instanceof DarajaError && error.status === undefined // ResponseCode != 0 on a 200
      if (definite || rejected) await store.delete(keys.init(challenge.id))
      else await put(keys.init(challenge.id), { state: 'uncertain', until: Date.now() + uncertainWindow }, lockTtl)
      log('initiate.failed', { challengeId: challenge.id, outcome: definite || rejected ? 'rejected' : 'unknown', error: String(error) })
      if (definite || rejected) return json({ error: 'initiate_failed', message: (error as Error).message }, 502)
      const retryAfter = Math.ceil(uncertainWindow / 1000)
      return json(
        { error: 'outcome_unknown', message: 'Safaricom did not answer. If a prompt arrived, approve it; otherwise retry later.', retryAfter },
        503,
        { 'retry-after': String(retryAfter) },
      )
    }
  }

  async function startCharge(challenge: Challenge.Challenge, phone: string, lockTtl: number) {
    const request = challenge.request as { amount: string; recipient: string; description?: string }
    const push = await daraja.stkPush({
      phone,
      amount: request.amount,
      partyB: request.recipient,
      shortcodeType,
      accountReference: config.accountReference ?? 'MPP',
      description: request.description ?? 'MPP payment',
      callbackUrl: urls.stkCallback,
    })
    const id = push.CheckoutRequestID
    const rec: StkRecord = {
      kind: 'stk',
      challengeId: challenge.id,
      amount: request.amount,
      recipient: request.recipient,
      phone,
      status: 'pending',
      createdAt: Date.now(),
    }
    // A callback may already have arrived and been parked as an orphan: adopt it.
    const orphan = await get<OrphanRecord>(keys.orphan(id))
    if (orphan) {
      rec.status = orphan.amount !== undefined && Number(orphan.amount) !== Number(rec.amount) ? 'failed' : 'paid'
      rec.mpesaReceiptNumber = orphan.mpesaReceiptNumber
      await store.delete(keys.orphan(id))
    }
    await put(keys.stk(id), rec)
    await put(keys.init(challenge.id), { state: 'started', id, kind: 'stk' }, lockTtl)
    return json({ id, kind: 'stk', status: 'pending', message: push.CustomerMessage ?? 'Approve the M-Pesa prompt on your phone' })
  }

  async function startSubscription(challenge: Challenge.Challenge, phone: string, lockTtl: number) {
    const request = challenge.request as {
      amount: string
      recipient: string
      periodCount: string
      periodUnit: Methods.PeriodUnit
      description?: string
      subscriptionExpires?: string
    }
    const frequency = Methods.toRatibaFrequency(request.periodCount, request.periodUnit)
    const ref = newRef()
    const now = new Date()
    const expiresAt = request.subscriptionExpires
      ? Date.parse(request.subscriptionExpires)
      : now.getTime() + (config.defaultSubscriptionMs ?? 365 * DAY)

    const rec: SubscriptionRecord = {
      kind: 'subscription',
      ref,
      challengeId: challenge.id,
      amount: request.amount,
      recipient: request.recipient,
      periodCount: request.periodCount,
      periodUnit: request.periodUnit,
      phone,
      accountReference: ref,
      status: 'pending',
      createdAt: now.getTime(),
      expiresAt,
    }
    // Write before calling Daraja so a fast callback always finds the record.
    await put(keys.sub(ref), rec)
    await put(keys.account(ref), ref, expiresAt + 30 * DAY - now.getTime())
    try {
      await daraja.createStandingOrder({
        name: `MPP ${ref}`,
        startDate: now,
        endDate: new Date(expiresAt),
        phone,
        amount: request.amount,
        frequency,
        receiver: request.recipient,
        shortcodeType,
        accountReference: ref,
        description: (request.description ?? 'MPP sub').slice(0, 13),
        callbackUrl: `${urls.ratibaCallback}?ref=${ref}`,
      })
    } catch (error) {
      const definite = error instanceof DarajaError && (error.status === undefined || error.status < 500)
      if (definite) throw error
      // Outcome unknown, but the ref is ours: let the client poll it. If Safaricom did create the
      // standing order, its callback activates the record; if not, it stays pending until the client gives up.
      log('ratiba.outcome_unknown', { ref, error: String(error) })
    }
    await put(keys.init(challenge.id), { state: 'started', id: ref, kind: 'subscription' }, lockTtl)
    return json({
      id: ref,
      kind: 'subscription',
      status: 'pending',
      message: 'Approve the M-Pesa Ratiba standing order on your phone',
    })
  }

  async function status(req: Request): Promise<Response> {
    const id = new URL(req.url).searchParams.get('id')
    if (!id) return json({ error: 'id is required' }, 400)

    const stk = await get<StkRecord>(keys.stk(id))
    if (stk) {
      let rec = stk
      if (rec.status === 'pending' && Date.now() - rec.createdAt >= queryAfter) rec = (await refreshStk(id)) ?? rec
      return json({ id, kind: 'stk', status: rec.status, reference: rec.mpesaReceiptNumber, reason: rec.reason })
    }
    const sub = await get<SubscriptionRecord>(keys.sub(id))
    if (sub)
      return json({
        id,
        kind: 'subscription',
        status: sub.status,
        reference: sub.lastTransactionId,
        paidThrough: sub.paidThrough ? new Date(sub.paidThrough).toISOString() : undefined,
        reason: sub.reason,
      })
    return json({ error: 'not_found' }, 404)
  }

  async function stkCallback(req: Request): Promise<Response> {
    const cb = parseStkCallback(await req.json())
    log('callback.stk', { ...cb })
    const updated = await mutate<StkRecord>(keys.stk(cb.checkoutRequestId), (r) => {
      if (cb.resultCode !== 0) return r.status === 'pending' ? { ...r, status: 'failed', reason: cb.resultDesc } : undefined
      const mismatch = cb.amount !== undefined && Number(cb.amount) !== Number(r.amount)
      if (mismatch) {
        if (r.consumedAt) log('stk.amount_mismatch_after_redeem', { id: cb.checkoutRequestId, paid: cb.amount, expected: r.amount })
        return r.consumedAt ? undefined : { ...r, status: 'failed', reason: `amount mismatch: paid ${cb.amount}, expected ${r.amount}` }
      }
      // Pending → paid; or STK Query already said paid: add the receipt number it could not give.
      if (r.status === 'pending' || (r.status === 'paid' && !r.mpesaReceiptNumber))
        return { ...r, status: 'paid', mpesaReceiptNumber: cb.mpesaReceiptNumber ?? r.mpesaReceiptNumber }
      return undefined
    })
    if (!updated && cb.resultCode === 0) {
      // Paid, but we have no record: Daraja timed out on our STK Push call yet sent the prompt,
      // or the record was lost. Keep it for adoption or manual reconciliation/refund.
      const orphan: OrphanRecord = {
        kind: 'orphan',
        checkoutRequestId: cb.checkoutRequestId,
        amount: cb.amount,
        mpesaReceiptNumber: cb.mpesaReceiptNumber,
        receivedAt: Date.now(),
      }
      await put(keys.orphan(cb.checkoutRequestId), orphan, 90 * DAY)
      log('payment.orphaned', { ...orphan })
    }
    return json(CALLBACK_ACK)
  }

  async function ratibaCallback(req: Request): Promise<Response> {
    const ref = new URL(req.url).searchParams.get('ref')
    const cb = parseRatibaCallback(await req.json())
    log('callback.ratiba', { ref, ...cb })
    if (ref) {
      await mutate<SubscriptionRecord>(keys.sub(ref), (s) => {
        if (s.status !== 'pending') return undefined
        if (!cb.ok)
          return {
            ...s,
            status: 'failed',
            reason:
              `${cb.description ?? `responseCode ${cb.responseCode}`}. ` +
              'If the customer has never used M-Pesa Ratiba, they must opt in first (*334# → M-PESA Ratiba → Standing Order Opt In).',
          }
        const now = new Date()
        return {
          ...s,
          status: 'active',
          activatedAt: now.getTime(),
          paidThrough: Methods.addPeriod(now, s.periodCount, s.periodUnit).getTime(),
          lastTransactionId: cb.transactionId,
        }
      })
      if (cb.transactionId && cb.ok) await Store.tryClaim(store, keys.usedTrans(cb.transactionId), Date.now() + 400 * DAY)
    }
    return json(CALLBACK_ACK)
  }

  /** Renewal collections arrive on the Paybill's C2B confirmation URL. */
  async function c2bCallback(req: Request): Promise<Response> {
    const c2b = parseC2BConfirmation(await req.json())
    log('callback.c2b', { ...c2b })
    const billRef = c2b.billRefNumber.trim().toUpperCase()
    const ref = await get<string>(keys.account(billRef))
    if (!ref) return json(CALLBACK_ACK)
    if (!(await Store.tryClaim(store, keys.usedTrans(c2b.transId), Date.now() + 400 * DAY))) return json(CALLBACK_ACK)

    await mutate<SubscriptionRecord>(keys.sub(ref), (s) => {
      if (s.status !== 'active') return undefined
      if (c2b.shortcode && c2b.shortcode !== s.recipient) {
        log('c2b.wrong_shortcode', { ref, shortcode: c2b.shortcode, expected: s.recipient })
        return undefined
      }
      if (Number(c2b.transAmount) < Number(s.amount)) {
        log('c2b.underpaid', { ref, paid: c2b.transAmount, expected: s.amount })
        return undefined
      }
      const now = Date.now()
      // Only a payment in the renewal window extends access. A collection that lands while most of
      // the period is still paid for (e.g. the first Ratiba debit arriving after activation) is the
      // payment for that period, not the next one.
      const remaining = (s.paidThrough ?? 0) - now
      if (remaining > periodMs(s, now) / 2) {
        log('c2b.within_paid_period', { ref, transId: c2b.transId })
        return { ...s, lastTransactionId: c2b.transId }
      }
      const base = s.paidThrough !== undefined && s.paidThrough + grace > now ? s.paidThrough : now
      return {
        ...s,
        paidThrough: Methods.addPeriod(new Date(base), s.periodCount, s.periodUnit).getTime(),
        lastTransactionId: c2b.transId,
      }
    })
    return json(CALLBACK_ACK)
  }

  /**
   * Handles the method's routes. Returns `undefined` for paths it does not own,
   * so it can sit in front of any fetch-style router.
   */
  async function handle(req: Request): Promise<Response | undefined> {
    const { pathname } = new URL(req.url)
    if (!pathname.startsWith(`${basePath}/`)) return undefined
    const route = pathname.slice(basePath.length)
    const callback =
      req.method === 'POST' &&
      (route === `/callback/stk/${config.callbackToken}` ? stkCallback
        : route === `/callback/ratiba/${config.callbackToken}` ? ratibaCallback
        : route === `/callback/c2b/${config.callbackToken}` ? c2bCallback
        : undefined)
    if (callback) {
      try {
        return await callback(req)
      } catch (error) {
        // Always acknowledge Safaricom, or it may keep resending; the error is logged for follow-up.
        log('callback.error', { route: route.replace(config.callbackToken, '…'), error: String(error) })
        return json(CALLBACK_ACK)
      }
    }
    try {
      if (req.method === 'POST' && route === '/initiate') return await initiate(req)
      if (req.method === 'GET' && route === '/status') return await status(req)
    } catch (error) {
      log('route.error', { route, error: String(error) })
      return json({ error: 'bad_request' }, 400)
    }
    return undefined
  }

  return {
    charge,
    subscription,
    handle,
    /** URLs to register with Safaricom (the C2B confirmation URL is needed for Ratiba renewals). */
    urls,
    daraja,
  }
}

/** Masks every Kenyan phone number found in log data (2547XXXXXXXX → 25471***678). */
function maskData(data: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(data))
    out[k] = typeof v === 'string' ? v.replace(/(?:\+?254|0)[17]\d{8}/g, (m) => maskPhone(m)) : v
  return out
}
