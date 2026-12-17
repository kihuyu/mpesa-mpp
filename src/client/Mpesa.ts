import { Challenge, Credential, Method } from 'mppx'
import * as Methods from '../Methods.js'

export type MpesaClientParameters = {
  /** M-Pesa number to prompt (07xx..., 2547..., +2547...). */
  phone: string | ((challenge: Challenge.Challenge) => string | Promise<string>)
  /**
   * Called once Safaricom has sent the prompt, so the agent or app can tell the
   * human to approve it on their phone.
   */
  onPrompt?: (info: { message: string; challenge: Challenge.Challenge; id: string }) => void
  /** Refuse any single charge above this many KES. Strongly recommended for agents. */
  maxChargeAmount?: number
  /** Refuse subscriptions costing more than this many KES per billing period. */
  maxSubscriptionAmount?: number
  /** Poll interval for the status URL. @default 2000 */
  pollIntervalMs?: number
  /** Give up after this long. @default 120000 (charge), 300000 (subscription) */
  timeoutMs?: number
  fetch?: typeof globalThis.fetch
}

type StatusBody = { status?: string; reason?: string; error?: string }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function pay(
  challenge: Challenge.Challenge,
  details: { initiateUrl: string; statusUrl: string },
  doneStatus: 'paid' | 'active',
  parameters: MpesaClientParameters,
  defaultTimeout: number,
): Promise<string> {
  const fetchFn = parameters.fetch ?? globalThis.fetch.bind(globalThis)
  const phone = typeof parameters.phone === 'function' ? await parameters.phone(challenge) : parameters.phone
  const deadline = Date.now() + (parameters.timeoutMs ?? defaultTimeout)
  const interval = parameters.pollIntervalMs ?? 2000

  // Initiate. Re-sending the same Challenge is safe: the server sends at most one prompt per Challenge.
  let started: { id?: string; message?: string; error?: string; retryAfter?: number } = {}
  let networkErrors = 0
  for (;;) {
    let res: Response
    try {
      res = await fetchFn(details.initiateUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ challenge: Challenge.serialize(challenge), phone }),
      })
    } catch (error) {
      if (++networkErrors > 2 || Date.now() >= deadline) throw error
      await sleep(Math.min(interval, 1000))
      continue
    }
    started = (await res.json().catch(() => ({}))) as typeof started
    if (res.ok && started.id) break
    if (res.status === 409 && started.error === 'in_progress' && Date.now() < deadline) {
      // Another request for this Challenge is talking to Safaricom right now.
      await sleep(Math.min((started.retryAfter ?? 1) * 1000, Math.max(deadline - Date.now(), 0)))
      continue
    }
    if (started.error === 'outcome_unknown')
      // Safaricom did not confirm whether a prompt was sent. Retrying could prompt twice, so stop here;
      // a later request gets a fresh Challenge. A payment made on a lost prompt is kept by the server.
      throw new Error(
        'M-Pesa did not confirm the payment request. If a prompt appeared on the phone and was approved, ' +
          'contact the merchant with the M-Pesa message; otherwise try again shortly.',
      )
    throw new Error(`M-Pesa initiate failed: ${started.error ?? res.status}${started.message ? ` (${started.message})` : ''}`)
  }
  const id = started.id!

  parameters.onPrompt?.({ message: started.message ?? 'Approve the M-Pesa prompt on your phone', challenge, id })

  const url = new URL(details.statusUrl)
  url.searchParams.set('id', id)
  while (Date.now() < deadline) {
    await sleep(interval)
    let body: StatusBody
    try {
      body = (await (await fetchFn(url)).json().catch(() => ({}))) as StatusBody
    } catch {
      continue // a dropped poll is not a failed payment
    }
    if (body.status === doneStatus) return id
    if (body.status === 'failed') throw new Error(`M-Pesa payment failed: ${body.reason ?? 'unknown reason'}`)
  }
  throw new Error('Timed out waiting for M-Pesa approval')
}

/** Client side of `mpesa` charge: STK Push, then poll until paid. */
export function charge(parameters: MpesaClientParameters) {
  return Method.toClient(Methods.charge, {
    async createCredential({ challenge }) {
      const amount = Number(challenge.request.amount)
      if (parameters.maxChargeAmount !== undefined && amount > parameters.maxChargeAmount)
        throw new Error(`Refusing M-Pesa charge of KES ${amount}: above maxChargeAmount (${parameters.maxChargeAmount})`)
      const id = await pay(challenge, challenge.request.methodDetails, 'paid', parameters, 120_000)
      return Credential.serialize(Credential.from({ challenge, payload: { checkoutRequestId: id } }))
    },
  })
}

/** Client side of `mpesa` subscription: Ratiba standing order, then poll until active. */
export function subscription(parameters: MpesaClientParameters) {
  return Method.toClient(Methods.subscription, {
    async createCredential({ challenge }) {
      const amount = Number(challenge.request.amount)
      if (parameters.maxSubscriptionAmount !== undefined && amount > parameters.maxSubscriptionAmount)
        throw new Error(
          `Refusing M-Pesa subscription of KES ${amount} per ${challenge.request.periodCount} ${challenge.request.periodUnit}: ` +
            `above maxSubscriptionAmount (${parameters.maxSubscriptionAmount})`,
        )
      const id = await pay(challenge, challenge.request.methodDetails, 'active', parameters, 300_000)
      return Credential.serialize(Credential.from({ challenge, payload: { standingOrderRef: id } }))
    },
  })
}

/** Both intents with the same settings. */
export function mpesa(parameters: MpesaClientParameters) {
  return [charge(parameters), subscription(parameters)] as const
}
