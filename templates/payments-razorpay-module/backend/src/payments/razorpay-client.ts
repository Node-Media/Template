// Plain fetch() against Razorpay's REST API — no `razorpay` npm
// package. Same reasoning as the Whop and email clients: a raw fetch()
// call is guaranteed Workers-compatible, where an SDK might carry
// Node-oriented dependencies (the official `razorpay` package pulls in
// `https`/`crypto` from Node) that aren't. Both signature checks below
// use Web Crypto (`crypto.subtle`), which Workers supports natively —
// no Node `crypto` import either.
//
// Razorpay's signatures are hex-encoded HMAC-SHA256 (unlike Whop's
// base64), and its two verification flows use two *different* keys:
//   - the post-checkout payment signature is keyed with RAZORPAY_KEY_SECRET
//   - the webhook signature is keyed with RAZORPAY_WEBHOOK_SECRET, a
//     separate value you choose in the dashboard (Settings > Webhooks)
// Don't mix them up — a webhook verified against KEY_SECRET always fails.

// Short, safe summary of a provider error response for logs: just the
// error code / description (truncated), never the whole body — provider
// error payloads can echo request data such as notes, user ids and emails.
async function errorSummary(res: Response): Promise<string> {
  try {
    const text = (await res.text()).slice(0, 4000);
    const j = JSON.parse(text) as Record<string, any>;
    const e = (j.error ?? j) as Record<string, unknown>;
    const parts = [e.code, e.description ?? e.message]
      .filter((v) => typeof v === "string" && v)
      .join(": ");
    return parts.slice(0, 200);
  } catch {
    return "";
  }
}

export type RazorpayEnv = {
  // Publishable — Razorpay Checkout uses this in the browser, so the
  // /checkout route hands it back to the frontend in its response.
  // Still read from env (not hardcoded) so test vs live keys swap
  // without a code change.
  RAZORPAY_KEY_ID?: string;
  RAZORPAY_KEY_SECRET?: string;
  RAZORPAY_WEBHOOK_SECRET?: string;
};

const RAZORPAY_API_BASE = "https://api.razorpay.com/v1";

export type CreateOrderArgs = {
  // In the smallest currency unit — paise for INR (₹295.00 => 29500),
  // matching Razorpay's own `amount` field exactly. Passing rupees here
  // is the classic 100x bug; the route validates it's a positive
  // integer but can't catch a wrong unit.
  amount: number;
  // Razorpay only supports INR for most accounts; defaults to "INR".
  currency?: string;
  // Your own reference string, <= 40 chars, ideally unique. The route
  // generates one if the caller doesn't pass it.
  receipt?: string;
  // Key-value metadata (<= 15 pairs, <= 256 chars each) — Razorpay
  // echoes this back on the order and on every related webhook payload,
  // which is how a future `order.paid` handler (step 4) correlates a
  // payment back to the user who started checkout.
  notes?: Record<string, string>;
};

export type RazorpayOrder = {
  id: string;
  amount: number;
  currency: string;
  status: string;
};

// Returns null (never throws) if RAZORPAY_KEY_ID/RAZORPAY_KEY_SECRET
// aren't configured yet or Razorpay's API errors — same fail-soft shape
// as Whop's createCheckoutSession(); the caller (routes.ts) turns a
// null into a real 503 so the client knows checkout can't proceed.
export async function createOrder(
  env: RazorpayEnv,
  args: CreateOrderArgs
): Promise<RazorpayOrder | null> {
  if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) {
    console.log(
      `[payments] RAZORPAY_KEY_ID/RAZORPAY_KEY_SECRET not configured — can't create an order for ${args.amount}.`
    );
    return null;
  }

  try {
    const res = await fetch(`${RAZORPAY_API_BASE}/orders`, {
      signal: AbortSignal.timeout(10_000),
      method: "POST",
      headers: {
        // Razorpay uses HTTP Basic auth: key_id as username,
        // key_secret as password.
        Authorization: `Basic ${btoa(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`)}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        amount: args.amount,
        currency: args.currency ?? "INR",
        receipt: args.receipt,
        notes: args.notes,
      }),
    });
    if (!res.ok) {
      console.error(`[payments] Razorpay orders error ${res.status}: ${await errorSummary(res)}`);
      return null;
    }
    const data = (await res.json()) as RazorpayOrder;
    return { id: data.id, amount: data.amount, currency: data.currency, status: data.status };
  } catch (err) {
    console.error(`[payments] Failed to reach Razorpay: ${String(err)}`);
    return null;
  }
}

// Verifies the signature Razorpay Checkout hands back to the frontend
// after a payment (`razorpay_payment_id` / `razorpay_order_id` /
// `razorpay_signature`), per Razorpay's docs:
//   expected = hex(HMAC_SHA256(`${order_id}|${payment_id}`, KEY_SECRET))
// The `order_id` MUST be the one your server created (routes.ts passes
// the value straight through from the client, but a real step-4 flow
// should look it up from the payment record instead of trusting the
// client's copy). Returns false — never throws — if the key isn't set.
export async function verifyPaymentSignature(
  env: RazorpayEnv,
  args: { orderId: string; paymentId: string; signature: string }
): Promise<boolean> {
  if (!env.RAZORPAY_KEY_SECRET) return false;
  if (!args.orderId || !args.paymentId || !args.signature) return false;

  const expected = await hmacSha256Hex(
    env.RAZORPAY_KEY_SECRET,
    `${args.orderId}|${args.paymentId}`
  );
  return timingSafeEqual(args.signature, expected);
}

function basicAuth(env: RazorpayEnv): string {
  return `Basic ${btoa(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`)}`;
}

export type RazorpaySubscription = {
  id: string;
  status: string;
  short_url: string;
  plan_id: string;
  current_end: number | null;
  paid_count: number;
};

// Creates a recurring subscription against a Plan you set up in the
// Razorpay dashboard (Subscriptions > Plans). Returns null (never
// throws) on missing keys or an API error — routes.ts turns that into a
// 503. `notes` propagates to every subscription.* webhook payload
// (payload.subscription.entity.notes), which is how the webhook handler
// links a charge back to the user + plan.
export async function createSubscription(
  env: RazorpayEnv,
  args: { planId: string; totalCount: number; notes?: Record<string, string> }
): Promise<RazorpaySubscription | null> {
  if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) {
    console.log("[payments] RAZORPAY keys not configured — can't create a subscription.");
    return null;
  }
  try {
    const res = await fetch(`${RAZORPAY_API_BASE}/subscriptions`, {
      signal: AbortSignal.timeout(10_000),
      method: "POST",
      headers: { Authorization: basicAuth(env), "Content-Type": "application/json" },
      body: JSON.stringify({
        plan_id: args.planId,
        total_count: args.totalCount,
        customer_notify: 1,
        notes: args.notes,
      }),
    });
    if (!res.ok) {
      console.error(`[payments] Razorpay subscriptions error ${res.status}: ${await errorSummary(res)}`);
      return null;
    }
    return (await res.json()) as RazorpaySubscription;
  } catch (err) {
    console.error(`[payments] Failed to reach Razorpay: ${String(err)}`);
    return null;
  }
}

// cancelAtCycleEnd true  -> access continues until the current cycle ends
//                  false -> immediate. Returns true on success; the row
// transitions on the subscription.cancelled webhook regardless.
export async function cancelSubscription(
  env: RazorpayEnv,
  subscriptionId: string,
  cancelAtCycleEnd: boolean
): Promise<boolean> {
  if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) return false;
  try {
    const res = await fetch(`${RAZORPAY_API_BASE}/subscriptions/${subscriptionId}/cancel`, {
      signal: AbortSignal.timeout(10_000),
      method: "POST",
      headers: { Authorization: basicAuth(env), "Content-Type": "application/json" },
      body: JSON.stringify({ cancel_at_cycle_end: cancelAtCycleEnd ? 1 : 0 }),
    });
    if (!res.ok) {
      console.error(`[payments] Razorpay cancel error ${res.status}: ${await errorSummary(res)}`);
      return false;
    }
    return true;
  } catch (err) {
    console.error(`[payments] Failed to reach Razorpay: ${String(err)}`);
    return false;
  }
}

// Upgrade / downgrade in place. `scheduleChangeAt: "now"` applies from
// the next charge (no mid-cycle proration — Razorpay doesn't do it);
// "cycle_end" defers until the current cycle finishes. Fires a
// subscription.updated webhook.
export async function changeSubscriptionPlan(
  env: RazorpayEnv,
  subscriptionId: string,
  args: { planId: string; scheduleChangeAt: "now" | "cycle_end" }
): Promise<boolean> {
  if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) return false;
  try {
    const res = await fetch(`${RAZORPAY_API_BASE}/subscriptions/${subscriptionId}`, {
      signal: AbortSignal.timeout(10_000),
      method: "PATCH",
      headers: { Authorization: basicAuth(env), "Content-Type": "application/json" },
      body: JSON.stringify({
        plan_id: args.planId,
        schedule_change_at: args.scheduleChangeAt,
        customer_notify: 1,
      }),
    });
    if (!res.ok) {
      console.error(`[payments] Razorpay update error ${res.status}: ${await errorSummary(res)}`);
      return false;
    }
    return true;
  } catch (err) {
    console.error(`[payments] Failed to reach Razorpay: ${String(err)}`);
    return false;
  }
}

export async function getSubscription(
  env: RazorpayEnv,
  subscriptionId: string
): Promise<RazorpaySubscription | null> {
  if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) return null;
  try {
    const res = await fetch(`${RAZORPAY_API_BASE}/subscriptions/${subscriptionId}`, {
      signal: AbortSignal.timeout(10_000),
      headers: { Authorization: basicAuth(env) },
    });
    if (!res.ok) {
      console.error(`[payments] Razorpay get subscription error ${res.status}: ${await errorSummary(res)}`);
      return null;
    }
    return (await res.json()) as RazorpaySubscription;
  } catch (err) {
    console.error(`[payments] Failed to reach Razorpay: ${String(err)}`);
    return null;
  }
}

// The subscription-flow counterpart to verifyPaymentSignature: when
// Razorpay Checkout is opened with `subscription_id`, its success
// handler returns razorpay_payment_id / razorpay_subscription_id /
// razorpay_signature, and the signed string is
// `${payment_id}|${subscription_id}` (note: payment id FIRST here, the
// opposite order to the one-time order flow). Keyed with KEY_SECRET.
export async function verifySubscriptionSignature(
  env: RazorpayEnv,
  args: { paymentId: string; subscriptionId: string; signature: string }
): Promise<boolean> {
  if (!env.RAZORPAY_KEY_SECRET) return false;
  if (!args.paymentId || !args.subscriptionId || !args.signature) return false;
  const expected = await hmacSha256Hex(
    env.RAZORPAY_KEY_SECRET,
    `${args.paymentId}|${args.subscriptionId}`
  );
  return timingSafeEqual(args.signature, expected);
}

// Verifies an inbound webhook, per Razorpay's docs:
//   expected = hex(HMAC_SHA256(<raw request body>, WEBHOOK_SECRET))
// compared against the `X-Razorpay-Signature` header. The raw body —
// not a re-serialized JSON.stringify of the parsed object — must be
// what gets signed; the caller (routes.ts) reads it as text before
// parsing, in that order.
//
// Unlike Whop, Razorpay's webhook scheme has no signed timestamp
// header, so there's no replay-window check here — idempotency (the
// webhook_event table, keyed on the `X-Razorpay-Event-Id` header) is
// what makes redelivery safe.
export async function verifyRazorpayWebhook(
  env: RazorpayEnv,
  signature: string | null,
  rawBody: string
): Promise<boolean> {
  // Never treat an unverifiable request as valid — if the secret isn't
  // configured yet, every webhook gets rejected (401) rather than
  // silently accepted. This is an inbound trust boundary, same as
  // Whop's verifyWhopWebhook().
  if (!env.RAZORPAY_WEBHOOK_SECRET) return false;
  if (!signature) return false;

  const expected = await hmacSha256Hex(env.RAZORPAY_WEBHOOK_SECRET, rawBody);
  return timingSafeEqual(signature, expected);
}

async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Constant-time string comparison — a plain `===` on attacker-influenced
// input leaks timing information about how many leading characters
// matched, which is exactly what signature comparison must not do.
function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let result = 0;
  for (let i = 0; i < a.length; i++) {
    result |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return result === 0;
}
