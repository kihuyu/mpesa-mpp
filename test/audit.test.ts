/**
 * Regression tests for the December 2026 review. Each test asserts the correct behaviour;
 * all of the "review #" tests failed against v0.1.0.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { Challenge, Credential } from 'mppx'
import { Mppx, Store, mpesa } from '../src/server/index.js'
import { Mppx as ClientMppx, mpesa as clientMpesa } from '../src/client/index.js'
import { keys, type StkRecord, type SubscriptionRecord } from '../src/server/State.js'

const SECRET = 'audit-secret-key-0123456789-abcdefghij'
const ORIGIN = 'https://api.test'
const TOKEN = 'cbtoken_0123456789abcdef'

type Handler = (path: string, body: any) => Response | Promise<Response>

function setup(handlers: Record<string, Handler> = {}, opts: { logs?: Array<[string, any]>; identify?: boolean } = {}) {
  const calls: Record<string, number> = {}
  const darajaFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    calls[url.pathname] = (calls[url.pathname] ?? 0) + 1
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    const h = handlers[url.pathname]
    if (h) return h(url.pathname, body)
    if (url.pathname === '/oauth/v1/generate') return Response.json({ access_token: 't', expires_in: '3599' })
    if (url.pathname === '/mpesa/stkpushquery/v1/query')
      return Response.json({ ResponseCode: '0', CheckoutRequestID: body.CheckoutRequestID, ResultCode: '0', ResultDesc: 'ok' })
    if (url.pathname === '/standingorder/v1/createStandingOrderExternal')
      return Response.json({ ResponseHeader: { responseCode: '200' }, ResponseBody: { responseCode: '200' } })
    return Response.json({ MerchantRequestID: 'm', CheckoutRequestID: `ws_CO_${calls[url.pathname]}`, ResponseCode: '0', ResponseDescription: 'ok' })
  }
  const store = Store.memory()
  const m = mpesa({
    daraja: { environment: 'sandbox', consumerKey: 'k', consumerSecret: 's', shortcode: '174379', passkey: 'p', fetch: darajaFetch },
    store,
    secretKey: SECRET,
    publicUrl: ORIGIN,
    callbackToken: TOKEN,
    identify: opts.identify === false ? undefined : ({ headers }) => headers.get('x-user') ?? undefined,
    stkQueryAfterMs: 0,
    log: (e, d) => opts.logs?.push([e, d]),
  })
  const mppx = Mppx.create({ methods: [m.charge, m.subscription], secretKey: SECRET, realm: 'api.test' })
  const app = async (req: Request): Promise<Response> => {
    const h = await m.handle(req)
    if (h) return h
    const path = new URL(req.url).pathname
    const r =
      path === '/plan'
        ? await mppx.mpesa.subscription({ amount: '500', periodCount: '1', periodUnit: 'month' })(req)
        : await mppx.mpesa.charge({ amount: '10' })(req)
    if (r.status === 402) return r.challenge
    return r.withReceipt(Response.json({ ok: true }))
  }
  const call = (path: string, init?: RequestInit) => app(new Request(`${ORIGIN}${path}`, init))
  const post = (path: string, body: unknown) => call(path, { method: 'POST', body: JSON.stringify(body) })
  const initiate = async (challenge: Challenge.Challenge) =>
    post('/mpp/initiate', { challenge: Challenge.serialize(challenge), phone: '0712345678' })
  const stkCallback = (id: string, receipt = 'QK123ABC', amount = 10) =>
    post(`/mpp/callback/stk/${TOKEN}`, {
      Body: { stkCallback: { MerchantRequestID: 'm', CheckoutRequestID: id, ResultCode: 0, ResultDesc: 'ok',
        CallbackMetadata: { Item: [{ Name: 'Amount', Value: amount }, { Name: 'MpesaReceiptNumber', Value: receipt }] } } },
    })
  const ratibaCallback = (ref: string, txn = 'SC8F2IQMH5') =>
    post(`/mpp/callback/ratiba/${TOKEN}?ref=${ref}`, {
      responseHeader: { responseCode: '0' },
      responseBody: { responseData: [{ name: 'TransactionID', value: txn }, { name: 'responseCode', value: '0' }, { name: 'Status', value: 'OKAY' }] },
    })
  const c2b = (ref: string, transId: string, shortcode = '174379') =>
    post(`/mpp/callback/c2b/${TOKEN}`, { TransID: transId, TransAmount: '500.00', BusinessShortCode: shortcode, BillRefNumber: ref })
  const appFetch: typeof fetch = async (input, init) => app(input instanceof Request ? input : new Request(String(input), init))
  return { m, store, calls, call, post, initiate, stkCallback, ratibaCallback, c2b, appFetch }
}

const credentialHeader = (challenge: Challenge.Challenge, payload: unknown) => ({
  [Challenge.credentialHeader(challenge)]: Credential.serialize(Credential.from({ challenge, payload })),
})

describe('review #1: STK query vs late callback', () => {
  it('a late callback still records the receipt number after STK Query marked the payment paid', async () => {
    const t = setup()
    const challenge = Challenge.fromResponse(await t.call('/premium'))
    const { id } = (await (await t.initiate(challenge)).json()) as { id: string }
    await t.call(`/mpp/status?id=${id}`) // query fires first → paid, no receipt
    await t.stkCallback(id, 'QK999REAL') // the real callback arrives late
    const rec = (await t.store.get(keys.stk(id))) as StkRecord
    assert.equal(rec.mpesaReceiptNumber, 'QK999REAL')
  })

  it('a "still processing" query answer (ResultCode 4999) does not fail the payment', async () => {
    const t = setup({
      '/mpesa/stkpushquery/v1/query': (_p, b) =>
        Response.json({ ResponseCode: '0', CheckoutRequestID: b.CheckoutRequestID, ResultCode: '4999', ResultDesc: 'The transaction is still under processing' }),
    })
    const challenge = Challenge.fromResponse(await t.call('/premium'))
    const { id } = (await (await t.initiate(challenge)).json()) as { id: string }
    const status = (await (await t.call(`/mpp/status?id=${id}`)).json()) as { status: string }
    assert.equal(status.status, 'pending')
  })

  it('status polling does not call STK Query on every poll', async () => {
    const t = setup({
      '/mpesa/stkpushquery/v1/query': () => Response.json({ errorCode: '500.001.1001', errorMessage: 'The transaction is being processed' }, { status: 500 }),
    })
    const challenge = Challenge.fromResponse(await t.call('/premium'))
    const { id } = (await (await t.initiate(challenge)).json()) as { id: string }
    for (let i = 0; i < 10; i++) await t.call(`/mpp/status?id=${id}`)
    // Concurrent pollers (same millisecond) must not each fire a query either.
    await Promise.all(Array.from({ length: 10 }, () => t.call(`/mpp/status?id=${id}`)))
    assert.equal(t.calls['/mpesa/stkpushquery/v1/query'] ?? 0, 1, `queried ${t.calls['/mpesa/stkpushquery/v1/query']} times`)
  })
})

describe('review #2: initiate retries', () => {
  it('a timeout from Daraja does not allow a second STK prompt for the same challenge', async () => {
    let n = 0
    const t = setup({
      '/mpesa/stkpush/v1/processrequest': () => {
        n++
        if (n === 1) throw new TypeError('fetch failed') // Safaricom may still have sent the prompt
        return Response.json({ MerchantRequestID: 'm', CheckoutRequestID: `ws_CO_${n}`, ResponseCode: '0', ResponseDescription: 'ok' })
      },
    })
    const challenge = Challenge.fromResponse(await t.call('/premium'))
    await t.initiate(challenge)
    await t.initiate(challenge) // client retries
    assert.equal(n, 1, 'second STK Push sent to the phone')
  })

  it('a lock left in "starting" by a crash does not block the challenge forever', async () => {
    const t = setup()
    const challenge = Challenge.fromResponse(await t.call('/premium'))
    await t.store.put(keys.init(challenge.id), { state: 'starting', startedAt: Date.now() - 5 * 60_000 } as any)
    const res = await t.initiate(challenge)
    assert.notEqual(res.status, 409)
  })
})

describe('review #3: subscription credential replay', () => {
  it('a second identity cannot bind an already-redeemed subscription credential', async () => {
    const t = setup()
    const challenge = Challenge.fromResponse(await t.call('/plan', { headers: { 'x-user': 'alice' } }))
    const { id: ref } = (await (await t.initiate(challenge)).json()) as { id: string }
    await t.ratibaCallback(ref)
    const header = credentialHeader(challenge, { standingOrderRef: ref })
    const alice = await t.call('/plan', { headers: { 'x-user': 'alice', ...header } })
    assert.equal(alice.status, 200)
    const bobReplay = await t.call('/plan', { headers: { 'x-user': 'bob', ...header } })
    assert.notEqual(bobReplay.status, 200, 'replayed credential accepted')
    const bobLater = await t.call('/plan', { headers: { 'x-user': 'bob' } })
    assert.equal(bobLater.status, 402, 'bob got access to alice’s subscription')
  })
})

describe('review #4: first Ratiba collection', () => {
  it('a C2B confirmation right after activation does not add a second free period', async () => {
    const t = setup()
    const challenge = Challenge.fromResponse(await t.call('/plan', { headers: { 'x-user': 'alice' } }))
    const { id: ref } = (await (await t.initiate(challenge)).json()) as { id: string }
    await t.ratibaCallback(ref, 'SC8F2IQMH5')
    const before = ((await t.store.get(keys.sub(ref))) as SubscriptionRecord).paidThrough!
    await t.c2b(ref, 'QK1FIRSTDEBIT') // same first collection, different transaction id
    const after = ((await t.store.get(keys.sub(ref))) as SubscriptionRecord).paidThrough!
    assert.equal(after, before)
  })

  it('a C2B confirmation to a different shortcode does not extend the subscription', async () => {
    const t = setup()
    const challenge = Challenge.fromResponse(await t.call('/plan', { headers: { 'x-user': 'alice' } }))
    const { id: ref } = (await (await t.initiate(challenge)).json()) as { id: string }
    await t.ratibaCallback(ref)
    const rec = (await t.store.get(keys.sub(ref))) as SubscriptionRecord
    await t.store.put(keys.sub(ref), { ...rec, paidThrough: Date.now() + 60_000 }) // renewal due
    await t.c2b(ref, 'QK2OTHERSHORT', '999999')
    const after = ((await t.store.get(keys.sub(ref))) as SubscriptionRecord).paidThrough!
    assert.ok(after < Date.now() + 120_000)
  })
})

describe('review #5: Daraja client', () => {
  it('concurrent requests share one OAuth token request', async () => {
    const t = setup()
    const challenges = await Promise.all([1, 2, 3, 4, 5].map(async () => Challenge.fromResponse(await t.call('/premium'))))
    await Promise.all(challenges.map((c) => t.initiate(c)))
    assert.equal(t.calls['/oauth/v1/generate'], 1)
  })
})

describe('review #6: callbacks', () => {
  it('a malformed callback is acknowledged with 200 so Safaricom does not retry', async () => {
    const t = setup()
    const res = await t.post(`/mpp/callback/stk/${TOKEN}`, { unexpected: true })
    assert.equal(res.status, 200)
  })
})

describe('hardening beyond the review', () => {
  it('the client stops, without a second prompt, when Safaricom does not confirm the STK Push', async () => {
    let pushes = 0
    const t = setup({
      '/mpesa/stkpush/v1/processrequest': () => {
        pushes++
        throw new TypeError('fetch failed')
      },
    })
    const { fetch } = ClientMppx.create({
      methods: [...clientMpesa({ phone: '0712345678', pollIntervalMs: 5, timeoutMs: 2000, fetch: t.appFetch })],
      polyfill: false,
      fetch: t.appFetch,
    })
    await assert.rejects(fetch(`${ORIGIN}/premium`), /did not confirm/)
    assert.equal(pushes, 1)
  })

  it('a paid callback that beats our own write is adopted, not lost', async () => {
    let t!: ReturnType<typeof setup>
    t = setup({
      '/mpesa/stkpush/v1/processrequest': async () => {
        await t.stkCallback('ws_CO_FAST', 'QKFAST123') // Safaricom answers before our record exists
        return Response.json({ MerchantRequestID: 'm', CheckoutRequestID: 'ws_CO_FAST', ResponseCode: '0', ResponseDescription: 'ok' })
      },
    })
    const challenge = Challenge.fromResponse(await t.call('/premium'))
    await t.initiate(challenge)
    const rec = (await t.store.get(keys.stk('ws_CO_FAST'))) as StkRecord
    assert.equal(rec.status, 'paid')
    assert.equal(rec.mpesaReceiptNumber, 'QKFAST123')
  })

  it('phone numbers are masked in logs', async () => {
    const logs: Array<[string, any]> = []
    const t = setup({}, { logs })
    await t.post(`/mpp/callback/stk/${TOKEN}`, {
      Body: { stkCallback: { CheckoutRequestID: 'x', ResultCode: 0, ResultDesc: 'ok',
        CallbackMetadata: { Item: [{ Name: 'PhoneNumber', Value: 254712345678 }] } } },
    })
    const text = JSON.stringify(logs)
    assert.ok(!text.includes('254712345678'), text)
    assert.ok(text.includes('25471***678'))
  })

  it('a subscription credential without an identity is refused before access is granted', async () => {
    const t = setup()
    const challenge = Challenge.fromResponse(await t.call('/plan', { headers: { 'x-user': 'alice' } }))
    const { id: ref } = (await (await t.initiate(challenge)).json()) as { id: string }
    await t.ratibaCallback(ref)
    const anonymous = await t.call('/plan', { headers: credentialHeader(challenge, { standingOrderRef: ref }) })
    assert.equal(anonymous.status, 402)
  })

  it('without identify, a subscription credential is still single use', async () => {
    const t = setup({}, { identify: false })
    const challenge = Challenge.fromResponse(await t.call('/plan'))
    const { id: ref } = (await (await t.initiate(challenge)).json()) as { id: string }
    await t.ratibaCallback(ref)
    const header = credentialHeader(challenge, { standingOrderRef: ref })
    assert.equal((await t.call('/plan', { headers: header })).status, 200)
    assert.notEqual((await t.call('/plan', { headers: header })).status, 200)
  })
})
