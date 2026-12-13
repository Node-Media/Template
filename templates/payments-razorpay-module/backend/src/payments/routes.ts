import { Hono } from "hono";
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

type Bindings = AuthEnv & RazorpayEnv & PaymentEmailEnv;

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
    const auth = getAuth(c.env, getDb(c.env));
    const session = await auth.api.getSession({ headers: c.req.raw.headers });
    if (!session) return c.json({ error: "Unauthorized" }, 401);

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
  .post("/verify", async (c) => {
    const auth = getAuth(c.env, getDb(c.env));
    const session = await auth.api.getSession({ headers: c.req.raw.headers });
    if (!session) return c.json({ error: "Unauthorized" }, 401);

    // Razorpay Checkout's handler returns snake_case fields — the
    // frontend passes them straight through.
    const body = await c.req
      .json<{
        razorpay_payment_id?: string;
        razorpay_order_id?: string;
        razorpay_subscription_id?: string;
        razorpay_signature?: string;
      }>()
      .catch(() => null);
    if (!body?.razorpay_payment_id || !body?.razorpay_signature) {
      return c.json({ error: "razorpay_payment_id and razorpay_signature are required" }, 400);
    }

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
    console.log(
      `[payments] razorpay ${body.razorpay_subscription_id ?? body.razorpay_order_id} verified for user ${session.user.id}.`
    );
    return c.json({ ok: true });
  })
  .post("/subscription/cancel", async (c) => {
    const db = getDb(c.env);
    const auth = getAuth(c.env, db);
    const session = await auth.api.getSession({ headers: c.req.raw.headers });
    if (!session) return c.json({ error: "Unauthorized" }, 401);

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
    const db = getDb(c.env);
    const auth = getAuth(c.env, db);
    const session = await auth.api.getSession({ headers: c.req.raw.headers });
    if (!session) return c.json({ error: "Unauthorized" }, 401);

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
    // bytes Razorpay sent.
    const rawBody = await c.req.text();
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

    // Idempotency: Razorpay retries failed deliveries. The unique id is
    // the X-Razorpay-Event-Id header (not a body field); fall back to
    // the signature (a deterministic HMAC over the body) if it's absent.
    const eventId =
      c.req.header("x-razorpay-event-id") ?? (c.req.header("x-razorpay-signature") as string);

    const [inserted] = await getDb(c.env)
      .insert(webhookEvent)
      .values({ id: eventId, provider: "razorpay", type: event.event })
      .onConflictDoNothing({ target: webhookEvent.id })
      .returning();

    if (!inserted) {
      return c.json({ ok: true, duplicate: true });
    }

    // First sighting only. Isolated so a handler bug can't 500 the
    // webhook into an endless Razorpay retry (the event is already
    // recorded).
    try {
      await applyRazorpayWebhookEvent(getDb(c.env), c.env, event);
    } catch (err) {
      console.error(
        `[payments] razorpay handler error for ${event.event} (${eventId}): ${String(err)}`
      );
    }

    return c.json({ ok: true });
  });
