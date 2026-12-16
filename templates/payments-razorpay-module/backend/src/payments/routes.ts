import { Hono } from "hono";
import { validator } from "hono/validator";
import { eq } from "drizzle-orm";
import type { AuthEnv } from "../auth/auth";
import { getAuth } from "../auth/auth";
import { getDb } from "../db/client";
import { webhookEvent } from "../db/schema";
import {
  createOrder,
  createSubscription,
  cancelSubscription,
  changeSubscriptionPlan,
  verifyPaymentSignature,
  verifySubscriptionSignature,
  verifyRazorpayWebhook,
  type RazorpayEnv,
} from "./razorpay-client";
import { getPlan } from "./plans";
import { getActiveSubscriptionForUser } from "./subscription-store";
import { commonPaymentsRoutes } from "./common-routes";
import { applyRazorpayWebhookEvent, type RazorpayWebhookEvent } from "./webhook-handlers";
import type { PaymentEmailEnv } from "./emails";
import { hasSessionCookie, userAllowed } from "../auth/throttle";

type Bindings = AuthEnv & RazorpayEnv & PaymentEmailEnv;

const MAX_WEBHOOK_BODY_BYTES = 256 * 1024;

// Reads a webhook body as text, refusing anything over the cap before
// (Content-Length) or while (streamed) buffering it — this runs before
// signature verification, so it's reachable by unauthenticated callers.
async function readWebhookBody(req: Request): Promise<string | null> {
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_WEBHOOK_BODY_BYTES) return null;
  if (!req.body) return "";
  const reader = req.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_WEBHOOK_BODY_BYTES) {
      await reader.cancel().catch(() => {});
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

// Tenant-mode-agnostic (see the Whop module's routes.ts for the full
// rationale) — a payment is attributed to the signed-in user via
// notes.userId, never an org.
//
// Mounts under /api/payments:
//   GET  /plans, /subscription, /entitlements   (commonPaymentsRoutes)
//   POST /checkout             create a subscription (recurring plan) or
//                              an order (one_time plan) for a planKey
//   POST /verify              verify the signature Razorpay Checkout's
//                              success handler returns (order OR
//                              subscription flow) — user-facing "did it
//                              work", NOT the source of truth
//   POST /subscription/cancel  cancel the caller's subscription
//   POST /subscription/change  upgrade/downgrade in place (PATCH)
//   POST /webhook             verified + deduped Razorpay event stream —
//                              THIS is the source of truth
export const paymentsRoutes = new Hono<{ Bindings: Bindings }>()
  .route("/", commonPaymentsRoutes)
  .post("/checkout", async (c) => {
    if (!hasSessionCookie(c.req.raw.headers)) return c.json({ error: "Unauthorized" }, 401);
    const db = getDb(c.env);
    const auth = getAuth(c.env, db);
    const session = await auth.api.getSession({ headers: c.req.raw.headers });
    if (!session) return c.json({ error: "Unauthorized" }, 401);
    if (!(await userAllowed(db, session.user.id, "payments", { window: 600, max: 20 }))) {
      return c.json({ error: "Too many requests — slow down and try again shortly" }, 429);
    }

    const body = await c.req.json<{ planKey?: string }>().catch(() => null);
    const plan = body?.planKey ? getPlan(body.planKey) : undefined;
    if (!body?.planKey || !plan) return c.json({ error: "Unknown planKey" }, 400);

    const notes = { userId: session.user.id, planKey: body.planKey };

    if (plan.kind === "subscription") {
      if (!plan.razorpay?.planId) {
        return c.json({ error: `plans.ts has no Razorpay planId for "${body.planKey}"` }, 400);
      }
      // total_count is the max number of billing cycles Razorpay will
      // attempt — 120 months ~= "until cancelled" for a monthly plan.
      const subscription = await createSubscription(c.env, {
        planId: plan.razorpay.planId,
        totalCount: 120,
        notes,
      });
      if (!subscription) return c.json({ error: "Payments aren't configured yet" }, 503);
      return c.json({
        kind: "subscription" as const,
        subscriptionId: subscription.id,
        shortUrl: subscription.short_url,
        keyId: c.env.RAZORPAY_KEY_ID,
      });
    }

    // one_time -> Orders API, amount straight from plans.ts.
    const order = await createOrder(c.env, {
      amount: plan.price.amount,
      currency: plan.price.currency,
      // <= 40 chars, must be unique per order for newer Razorpay
      // accounts. Random suffix + a short user hint for the dashboard.
      receipt: `rcpt_${session.user.id.slice(0, 6)}_${crypto.randomUUID().slice(0, 12)}`,
      notes,
    });
    if (!order) return c.json({ error: "Payments aren't configured yet" }, 503);
    return c.json({
      kind: "order" as const,
      orderId: order.id,
      amount: order.amount,
      currency: order.currency,
      keyId: c.env.RAZORPAY_KEY_ID,
    });
  })
  .post(
    "/verify",
    // validator() gives the route a typed JSON input, so the frontend can
    // call it through the Hono RPC client (apiClient) instead of a raw
    // fetch() — keeping the "no untyped calls to our own API" rule.
    // Razorpay Checkout's handler returns snake_case fields.
    validator("json", (value, c) => {
      const v = (value ?? {}) as Record<string, unknown>;
      const str = (k: string) => (typeof v[k] === "string" && v[k] ? (v[k] as string) : undefined);
      const razorpay_payment_id = str("razorpay_payment_id");
      const razorpay_signature = str("razorpay_signature");
      if (!razorpay_payment_id || !razorpay_signature) {
        return c.json({ error: "razorpay_payment_id and razorpay_signature are required" }, 400);
      }
      return {
        razorpay_payment_id,
        razorpay_signature,
        razorpay_order_id: str("razorpay_order_id"),
        razorpay_subscription_id: str("razorpay_subscription_id"),
      };
    }),
    async (c) => {
    if (!hasSessionCookie(c.req.raw.headers)) return c.json({ error: "Unauthorized" }, 401);
    const db = getDb(c.env);
    const auth = getAuth(c.env, db);
    const session = await auth.api.getSession({ headers: c.req.raw.headers });
    if (!session) return c.json({ error: "Unauthorized" }, 401);
    if (!(await userAllowed(db, session.user.id, "payments", { window: 600, max: 20 }))) {
      return c.json({ error: "Too many requests — slow down and try again shortly" }, 429);
    }

    const body = c.req.valid("json");

    let ok = false;
    if (body.razorpay_subscription_id) {
      ok = await verifySubscriptionSignature(c.env, {
        paymentId: body.razorpay_payment_id,
        subscriptionId: body.razorpay_subscription_id,
        signature: body.razorpay_signature,
      });
    } else if (body.razorpay_order_id) {
      ok = await verifyPaymentSignature(c.env, {
        orderId: body.razorpay_order_id,
        paymentId: body.razorpay_payment_id,
        signature: body.razorpay_signature,
      });
    } else {
      return c.json({ error: "razorpay_order_id or razorpay_subscription_id is required" }, 400);
    }
    if (!ok) return c.json({ error: "Invalid signature" }, 401);

    // Signature valid = the payment really happened. Entitlements are
    // still granted from the webhook (order.paid / subscription.charged)
    // — the browser can close before this runs.
    console.log("[payments] razorpay signature verified.");
    return c.json({ ok: true });
    }
  )
  .post("/subscription/cancel", async (c) => {
    if (!hasSessionCookie(c.req.raw.headers)) return c.json({ error: "Unauthorized" }, 401);
    const db = getDb(c.env);
    const auth = getAuth(c.env, db);
    const session = await auth.api.getSession({ headers: c.req.raw.headers });
    if (!session) return c.json({ error: "Unauthorized" }, 401);
    if (!(await userAllowed(db, session.user.id, "payments", { window: 600, max: 20 }))) {
      return c.json({ error: "Too many requests — slow down and try again shortly" }, 429);
    }

    const body = await c.req.json<{ atPeriodEnd?: boolean }>().catch(() => null);
    const sub = await getActiveSubscriptionForUser(db, session.user.id);
    if (!sub || sub.provider !== "razorpay") return c.json({ error: "No active subscription" }, 404);

    const ok = await cancelSubscription(
      c.env,
      sub.providerSubscriptionId,
      body?.atPeriodEnd !== false
    );
    if (!ok) return c.json({ error: "Could not cancel with Razorpay" }, 502);
    return c.json({ ok: true });
  })
  .post("/subscription/change", async (c) => {
    if (!hasSessionCookie(c.req.raw.headers)) return c.json({ error: "Unauthorized" }, 401);
    const db = getDb(c.env);
    const auth = getAuth(c.env, db);
    const session = await auth.api.getSession({ headers: c.req.raw.headers });
    if (!session) return c.json({ error: "Unauthorized" }, 401);
    if (!(await userAllowed(db, session.user.id, "payments", { window: 600, max: 20 }))) {
      return c.json({ error: "Too many requests — slow down and try again shortly" }, 429);
    }

    const body = await c.req.json<{ planKey?: string }>().catch(() => null);
    const plan = body?.planKey ? getPlan(body.planKey) : undefined;
    if (!body?.planKey || !plan) return c.json({ error: "Unknown planKey" }, 400);
    if (plan.kind !== "subscription" || !plan.razorpay?.planId) {
      return c.json({ error: `"${body.planKey}" is not a Razorpay subscription plan` }, 400);
    }
    const current = await getActiveSubscriptionForUser(db, session.user.id);
    if (!current || current.provider !== "razorpay") {
      return c.json({ error: "No active subscription to change" }, 404);
    }

    const ok = await changeSubscriptionPlan(c.env, current.providerSubscriptionId, {
      planId: plan.razorpay.planId,
      // Defer to cycle end — Razorpay does no mid-cycle proration, so an
      // immediate change would silently drop the value of the paid cycle.
      scheduleChangeAt: "cycle_end",
    });
    if (!ok) return c.json({ error: "Could not change plan with Razorpay" }, 502);
    return c.json({ ok: true, scheduled: true });
  })
  .post("/webhook", async (c) => {
    // Read as text FIRST — verifyRazorpayWebhook() signs the exact raw
    // bytes Razorpay sent. Size-capped: this runs pre-verification.
    const rawBody = await readWebhookBody(c.req.raw);
    if (rawBody === null) return c.json({ error: "Payload too large" }, 413);
    const verified = await verifyRazorpayWebhook(
      c.env,
      c.req.header("x-razorpay-signature") ?? null,
      rawBody
    );
    if (!verified) return c.json({ error: "Invalid signature" }, 401);

    let event: RazorpayWebhookEvent;
    try {
      event = JSON.parse(rawBody);
    } catch {
      return c.json({ error: "Malformed body" }, 400);
    }
    if (!event || typeof event.event !== "string") {
      return c.json({ error: "Malformed event" }, 400);
    }

    // Replay window. The HMAC covers only the body, so the body's own
    // `created_at` is the one trustworthy timestamp. Razorpay retries for
    // up to 24h; anything older than that is a replay, not a retry.
    if (typeof event.created_at === "number") {
      const ageSec = Date.now() / 1000 - event.created_at;
      if (ageSec > 25 * 60 * 60 || ageSec < -5 * 60) {
        return c.json({ error: "Event outside replay window" }, 400);
      }
    }

    // Idempotency key = hash of the SIGNED body. The X-Razorpay-Event-Id
    // header is NOT covered by the signature, so anyone holding one valid
    // delivery could replay it with a fresh header value and sidestep
    // dedup; the body hash can't be changed without breaking the HMAC.
    const eventId = `rzp_${await sha256Hex(rawBody)}`;

    const db = getDb(c.env);
    const [inserted] = await db
      .insert(webhookEvent)
      .values({ id: eventId, provider: "razorpay", type: event.event })
      .onConflictDoNothing({ target: webhookEvent.id })
      .returning();

    if (!inserted) {
      return c.json({ ok: true, duplicate: true });
    }

    // If the handler fails, un-record the event and return 500 so
    // Razorpay retries — otherwise a transient error would be deduped
    // away and the entitlement / email never applied. Handlers are
    // idempotent (upserts keyed on provider ids; purchases dedupe on
    // payment id).
    try {
      await applyRazorpayWebhookEvent(db, c.env, event);
    } catch (err) {
      console.error(`[payments] razorpay handler error for ${event.event} (${eventId}): ${String(err)}`);
      await db
        .delete(webhookEvent)
        .where(eq(webhookEvent.id, eventId))
        .catch((e) => console.error(`[payments] could not release webhook event: ${String(e)}`));
      return c.json({ error: "Handler failed" }, 500);
    }

    return c.json({ ok: true });
  });

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
