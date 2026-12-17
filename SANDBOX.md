# Testing with your Daraja sandbox credentials

Everything here runs on your own machine, and your keys stay in `.env` (which is gitignored).
The sandbox moves no real money. You'll need Node 22.9 or newer and, for callbacks, a tunnel
such as [ngrok](https://ngrok.com).

## 1. Set up `.env`

```bash
npm install
cp .env.example .env
```

Fill in:

| Variable | Where it comes from |
| --- | --- |
| `DARAJA_CONSUMER_KEY`, `DARAJA_CONSUMER_SECRET` | Your app on developer.safaricom.co.ke → My Apps |
| `DARAJA_SHORTCODE` | `174379` (Daraja's test Paybill) unless your app has another |
| `DARAJA_PASSKEY` | The Lipa na M-Pesa Online passkey for that shortcode (shown on Daraja's test/simulator page) |
| `MPESA_PHONE` | **Your own** Safaricom number. The prompt goes to this phone. |

## 2. Check STK Push (no tunnel needed)

```bash
npm run sandbox:check
```

This gets an OAuth token, sends a KES 1 STK Push to your phone, and asks Daraja for the result
until it settles. Approve the prompt with your PIN. Each failure prints a hint (wrong keys,
passkey mismatch, prompt cancelled, phone unreachable, and so on).

## 3. Check callbacks and Ratiba

Callbacks need a public https address:

```bash
ngrok http 3010                      # terminal 1, then copy the https URL
# in .env: PUBLIC_URL=https://<id>.ngrok-free.app
npm run sandbox:check -- --ratiba    # terminal 2
```

You'll get an STK prompt, then a Ratiba standing-order prompt (KES 1 daily for 2 days).
Every callback Safaricom sends is saved to:

- `sandbox-callbacks.jsonl`: raw, includes your phone number
- `sandbox-callbacks.masked.jsonl`: phone numbers masked, **safe to share**

If Ratiba fails with an access or product error, add the M-Pesa Ratiba API product to your
app on the Daraja portal. If it still fails, Ratiba may not be enabled for the shared sandbox
shortcode.

## 4. Run an example against the sandbox

```bash
# in .env:
#   MPP_SECRET_KEY=$(openssl rand -base64 32)
#   CALLBACK_TOKEN=$(openssl rand -hex 16)
ngrok http 3001                      # terminal 1; set PUBLIC_URL to this tunnel's URL
npm run example:soko:server          # terminal 2
npm run example:soko:agent           # terminal 3: approve the Ratiba prompt on your phone
```

For the weather example, tunnel port 3002 and use `example:weather:server` with
`example:weather:agent -- planting` (an STK prompt) or `-- fleet` (a Ratiba prompt).

## 5. Send back what you saw

Please share `sandbox-callbacks.masked.jsonl`. Safaricom's documented Ratiba callback examples
are inconsistent, and the real payloads let the parser in `src/daraja/Callbacks.ts` be fixed
to match exactly.
