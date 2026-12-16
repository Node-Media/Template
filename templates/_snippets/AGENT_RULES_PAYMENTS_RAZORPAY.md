### Razorpay payments: webhook rejects everything until configured, checkout 503s
**Symptom:** `POST /api/payments/webhook` returns 401 for every request
(including real ones from Razorpay), or `POST /api/payments/checkout`
returns 503, even though the routes clearly exist.
**Cause:** by design, not a bug. `RAZORPAY_WEBHOOK_SECRET` unset means
`verifyRazorpayWebhook()` (`backend/src/payments/razorpay-client.ts`)
can't verify anything, so it rejects every request rather than
accepting an unverified one — an inbound trust boundary. Same idea for
`RAZORPAY_KEY_ID`/`RAZORPAY_KEY_SECRET` and checkout — `createOrder()`
returns `null` without them and the route turns that into a real 503.
**Fix:** set all three via `.dev.vars`/`wrangler secret put`:
- `RAZORPAY_KEY_ID` + `RAZORPAY_KEY_SECRET` — dashboard **Settings >
  API Keys** (Test mode and Live mode have separate key pairs).
  `RAZORPAY_KEY_ID` is publishable — the `/checkout` route returns it to
  the frontend so Razorpay Checkout can open; it's kept with the
  secrets only so the frontend needs no env var of its own.
- `RAZORPAY_WEBHOOK_SECRET` — a value **you choose** when creating the
  webhook at **Settings > Webhooks**, pointing at
  `<BACKEND_URL>/api/payments/webhook`. It is NOT your key secret, and
  Test/Live webhooks have separate secrets. This template's
  Cloudflare-resource automation can't register the webhook URL for you
  — that's a Razorpay-dashboard step, done once per environment (local
  tunnel URL for testing, real `BACKEND_URL` for production).

**Two different keys for two different signatures — don't mix them:**
- the post-checkout **payment** signature (`razorpay_signature` from the
  Checkout handler) is `hex(HMAC_SHA256("{order_id}|{payment_id}",
  RAZORPAY_KEY_SECRET))`
- the **webhook** signature (`X-Razorpay-Signature` header) is
  `hex(HMAC_SHA256(<raw body>, RAZORPAY_WEBHOOK_SECRET))`

A webhook verified against `KEY_SECRET`, or a payment verified against
`WEBHOOK_SECRET`, always fails. Both are hex, not base64 (unlike Whop).

**`amount` is in paise, not rupees.** `POST /api/payments/checkout`
takes `amount` as an integer in the smallest currency unit — ₹295.00 is
`29500`. The route rejects a non-integer or non-positive amount but
cannot catch a wrong *unit*; passing rupees is a silent 100x bug.

**Encoding requirement:** `backend/src/payments/routes.ts`'s webhook
handler reads the request body as text *before* `JSON.parse()`-ing it —
the HMAC is computed over the exact raw bytes Razorpay sent, not a
re-serialized copy, or every signature check fails even with the right
secret.
**Idempotency:** the `webhook_event` table (`backend/src/db/schema.ts`)
records each event via `onConflictDoNothing()` — an atomic check, not a
select-then-insert. The key is a SHA-256 of the signed request body, NOT
the `X-Razorpay-Event-Id` header: the HMAC covers only the body, so the
header is attacker-controllable and a replay with a fresh header value
would sidestep dedup. Events whose body `created_at` is more than 25h
old (or in the future) are rejected as replays.
**Ordering:** `subscription.lastEventAt` stores the provider-side time of
the last event applied to each subscription. An event older than that is
dropped (and sends no email), so a delayed `activated` can't undo a
later `cancelled`. Never compare against our own `updatedAt` — that is
processing time, not event time.
**Failures retry:** if the handler throws, the `webhook_event` row is
deleted and the webhook returns 500, so Razorpay's retry is processed
instead of being deduped away. Keep handlers idempotent.

**Frontend integration (not shipped — wire it yourself):** load
`https://checkout.razorpay.com/v1/checkout.js`, call
`POST /api/payments/checkout` with `{ amount }`, then
`new Razorpay({ key: keyId, order_id: orderId, amount, currency,
handler })`. In `handler`, POST the returned `razorpay_order_id` /
`razorpay_payment_id` / `razorpay_signature` to
`POST /api/payments/verify` for immediate confirmation — but treat the
webhook as the real source of truth, since the browser can close before
`handler` runs. All calls go through the typed Hono RPC client
(`frontend/src/lib/api-client.ts`), not raw `fetch()`.

### Razorpay subscriptions + one-time payments (spec section 8, step 4)
The business logic on top of the plumbing is wired. Files:
- `backend/src/payments/plans.ts` — **you must edit this.** One entry
  per plan. For `kind:"subscription"` fill in `razorpay.planId` (a Plan
  id from the dashboard, Subscriptions > Plans). For `kind:"one_time"`
  omit the `razorpay` block — the Orders API charges `price.amount`
  (minor units — paise) directly. `POST /api/payments/checkout` returns
  **400** for a subscription plan whose `razorpay.planId` is `""`.
- `backend/src/payments/entitlements.ts` — `getEntitlements(db, userId)`
  and `requireEntitlement("cap")` (Hono middleware). Access is granted
  for subscription rows in `active`/`trialing`/`past_due` (past_due is a
  grace window) and `completed` purchases.
- `backend/src/payments/webhook-handlers.ts` —
  `applyRazorpayWebhookEvent()` maps `order.paid` (one-time) and
  `subscription.activated` / `.charged` / `.pending` / `.halted` /
  `.updated` / `.cancelled` / `.completed` onto the `subscription` /
  `purchase` tables. Metadata rides in `notes` (order notes for
  one-time, subscription notes for recurring).
- `backend/src/payments/emails.ts` — self-contained payment emails
  (logs until `RESEND_API_KEY`/`EMAIL_FROM` are set).
- Frontend: `frontend/src/routes/billing.tsx` + `frontend/src/lib/checkout.ts`
  (loads `checkout.js`, opens embedded Checkout with `subscription_id`
  or `order_id`).

**Two signature formats for the two Checkout flows** (both hex, keyed
with `RAZORPAY_KEY_SECRET`):
- one-time order: `HMAC(razorpay_order_id + "|" + razorpay_payment_id)`
- subscription: `HMAC(razorpay_payment_id + "|" + razorpay_subscription_id)`
  — payment id FIRST, the opposite order. `POST /api/payments/verify`
  picks the right one by which id the body carries.

**Plan change** is a real in-place `PATCH /v1/subscriptions/{id}`
(`POST /api/payments/subscription/change`), deferred to `cycle_end` —
Razorpay does no mid-cycle proration, so an immediate switch would drop
the value of the paid cycle.

**`order.paid` vs `payment.captured`:** the handler fulfils one-time
purchases on `order.paid` — it guarantees the order is fully paid and
carries the order-level `notes` (your `userId`/`planKey`) plus the
payment in one payload. `recordPurchase()` is idempotent on
`providerPaymentId`, so a duplicate/late `payment.captured` is harmless.

**Still the source of truth:** the webhook, not
`POST /api/payments/verify`.

