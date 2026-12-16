### Whop payments: webhook rejects everything until configured, checkout 503s
**Symptom:** `POST /api/payments/webhook` returns 401 for every request
(including real ones from Whop), or `POST /api/payments/checkout`
returns 503, even though the routes clearly exist.
**Cause:** by design, not a bug. `WHOP_WEBHOOK_SECRET` unset means
`verifyWhopWebhook()` (`backend/src/payments/whop-client.ts`) can't
verify anything, so it rejects every request rather than accepting an
unverified one — this is an inbound trust boundary, unlike
`sendEmail()`'s log-instead-of-send fallback for an outbound call.
Same idea for `WHOP_API_KEY` and checkout — `createCheckoutSession()`
returns `null` without a key, and the route turns that into a real 503
so the caller knows checkout can't proceed, instead of silently
succeeding.
**Fix:** set both via `.dev.vars`/`wrangler secret put`, same as
`RESEND_API_KEY`. `WHOP_API_KEY` comes from the Whop dashboard's
Account API Keys settings. `WHOP_WEBHOOK_SECRET` comes from Developer
> Webhooks — after creating a webhook there pointing at
`<BACKEND_URL>/api/payments/webhook`, copy the secret from that
webhook's **Secret** column (a `ws_...` string). Unlike Hyperdrive/KV/
R2, this template's Cloudflare-resource automation doesn't (and can't)
register the webhook URL for you — that's a Whop-dashboard step, not a
Cloudflare one, so it has to be done by hand once per environment
(local tunnel URL for testing, real BACKEND_URL for production).
**`WHOP_WEBHOOK_SECRET` is used as raw bytes, not base64-decoded** —
pass it to `crypto.subtle.importKey()` exactly as Whop gave it to you,
`ws_` prefix included. This is a real gotcha: most other
webhook-secret conventions (Svix's own, which Whop's header names
otherwise mirror exactly — `webhook-id`/`webhook-signature`/
`webhook-timestamp`) do base64-decode after stripping a prefix; Whop's
docs are explicit that this one doesn't.
**Encoding requirement:** `backend/src/payments/routes.ts`'s webhook
handler reads the request body as text *before* `JSON.parse()`-ing
it — the HMAC has to be computed over the exact raw bytes Whop sent,
not a re-serialized copy of the parsed object, or every signature
check fails even with the right secret.
**Idempotency:** the `webhook_event` table (`backend/src/db/schema.ts`)
records each event's Whop-assigned id via `onConflictDoNothing()` — an
atomic check, not a select-then-insert, since Whop delivers every
event at least once and can send the same one twice.
**Ordering:** `subscription.lastEventAt` holds the provider-side time of
the last event applied to each membership (`event.timestamp`, else the
signed `webhook-timestamp` header). An older event arriving late — an
`membership.activated` or `invoice.paid` after a `membership.deactivated`
— is dropped and sends no email. If the handler throws, the
`webhook_event` row is deleted and the webhook returns 500 so Whop's
retry is processed; keep handlers idempotent.
**Checkout `mode`:** `createCheckoutSession()` hardcodes `mode: "payment"`
— Whop's `checkout_configurations` endpoint requires it and `"payment"`
is the only valid value for a plan-based checkout.

### Whop subscriptions + one-time payments (spec section 8, step 4)
The business logic on top of the plumbing is wired. Files:
- `backend/src/payments/plans.ts` — **you must edit this.** One entry
  per plan; fill in `whop.planId` (from the Whop dashboard, Product >
  Pricing — a renewal plan for `kind:"subscription"`, a one_time plan
  for `kind:"one_time"`) and the `entitlements` each plan grants.
  `POST /api/payments/checkout` returns **400** for a planKey whose
  `whop.planId` is still `""`.
- `backend/src/payments/entitlements.ts` — `getEntitlements(db, userId)`
  and `requireEntitlement("cap")` (Hono middleware). Guard a route:
  `app.get("/api/thing", requireEntitlement("pro"), handler)`. Access is
  granted for subscription rows in status `active`/`trialing`/`past_due`
  (past_due is a deliberate grace window) and for `completed` purchases.
- `backend/src/payments/webhook-handlers.ts` — `applyWhopWebhookEvent()`
  maps events onto the `subscription` / `purchase` tables.
  **Whop ships two webhook generations.** This handles the newer
  Payments-API names (`membership.activated`, `membership.deactivated`,
  `invoice.paid`, `payment.succeeded`, `payment.failed`, …). If your
  dashboard webhook lists the legacy actions (`membership.went_valid` /
  `membership.went_invalid`), rename the `case` labels to match.
- `backend/src/payments/emails.ts` — self-contained payment emails
  (works with or without the email module; logs instead of sending
  until `RESEND_API_KEY`/`EMAIL_FROM` are set).
- Frontend: `frontend/src/routes/billing.tsx` (plan list, current plan,
  cancel) + `frontend/src/lib/checkout.ts` (redirects to Whop's hosted
  checkout).

**Plan change:** Whop's v1 API has no in-place plan swap.
`POST /api/payments/subscription/change` starts a new checkout carrying
`metadata.supersedes = <old membership id>`; when the new membership
activates, `applyWhopWebhookEvent` cancels the old one (`immediate`).
The user has to complete the new checkout for the switch to take effect.

**Still the source of truth:** the webhook, not
`POST /api/payments/verify`. The browser can close before any
client-side confirmation runs.

