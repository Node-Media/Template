import type { Db } from "../db/client";
import { getPlan, planKeyForProviderPlanId } from "./plans";
import {
  upsertSubscription,
  setSubscriptionStatus,
  getSubscriptionByProviderId,
  isStaleEvent,
  recordPurchase,
} from "./subscription-store";
import { sendPaymentEmail, type PaymentEmailEnv } from "./emails";
import type { RazorpayEnv } from "./razorpay-client";

export type RazorpayWebhookEvent = {
  event: string;
  // epoch seconds; part of the signed body
  created_at?: number;
  payload?: {
    subscription?: { entity?: Record<string, any> };
    payment?: { entity?: Record<string, any> };
    order?: { entity?: Record<string, any> };
  };
};

type HandlerEnv = RazorpayEnv & PaymentEmailEnv;

// Applies a verified, deduped Razorpay webhook to the subscription /
// purchase tables. Called from routes.ts after the event id is committed
// to webhook_event, wrapped in try/catch there.
//
// Event catalogue: razorpay.com/docs/webhooks/subscriptions/ and
// /docs/webhooks/orders/. Metadata rides in `notes` — subscription
// notes on payload.subscription.entity.notes, order notes on
// payload.order.entity.notes.
export async function applyRazorpayWebhookEvent(
  db: Db,
  env: HandlerEnv,
  event: RazorpayWebhookEvent
): Promise<void> {
  const sub = event.payload?.subscription?.entity;
  const pay = event.payload?.payment?.entity;
  const order = event.payload?.order?.entity;

  // Provider-side event time (signed body field, epoch seconds). Used to
  // order events per subscription: a delayed older event (an "activated"
  // that arrives after a "cancelled") must not overwrite newer state, and
  // must not trigger its email either. Compared against the last provider
  // event time stored on the row, never against our own processing time.
  const eventAt =
    typeof event.created_at === "number" ? new Date(event.created_at * 1000) : undefined;
  if (event.event.startsWith("subscription.") && typeof sub?.id === "string") {
    if (isStaleEvent(await getSubscriptionByProviderId(db, sub.id), eventAt)) return;
  }

  switch (event.event) {
    // One-time purchase fully paid. order.paid carries BOTH order + the
    // payment, and the order-level notes we set at createOrder().
    case "order.paid": {
      const notes: Record<string, string> = (order?.notes as Record<string, string>) ?? {};
      const userId = notes.userId;
      const planKey = notes.planKey;
      const paymentId = typeof pay?.id === "string" ? pay.id : "";
      if (!userId || !planKey || !paymentId) return;
      const plan = getPlan(planKey);
      if (!plan || plan.kind !== "one_time") return;

      const amount = typeof pay?.amount === "number" ? pay.amount : null;
      const currency = typeof pay?.currency === "string" ? pay.currency : null;
      const inserted = await recordPurchase(db, {
        provider: "razorpay",
        providerPaymentId: paymentId,
        userId,
        planKey,
        providerReferenceId: typeof order?.id === "string" ? order.id : null,
        amount,
        currency,
      });
      if (inserted) {
        await sendPaymentEmail(db, env, {
          kind: "purchase_completed",
          userId,
          planKey,
          amount,
          currency,
        });
      }
      return;
    }

    // A subscription became active / a cycle was charged (first or
    // renewal). `paid_count` tells first (1) from renewal (>1).
    case "subscription.activated":
    case "subscription.charged": {
      const subId = typeof sub?.id === "string" ? sub.id : "";
      if (!subId) return;
      const notes: Record<string, string> = (sub?.notes as Record<string, string>) ?? {};
      const existing = await getSubscriptionByProviderId(db, subId);
      const userId = existing?.userId ?? notes.userId;
      if (!userId) return; // first sighting with no attributable user — skip
      const planKey =
        notes.planKey ||
        existing?.planKey ||
        planKeyForProviderPlanId("razorpay", typeof sub?.plan_id === "string" ? sub.plan_id : "") ||
        "";
      if (!planKey) return;

      await upsertSubscription(db, {
        provider: "razorpay",
        providerSubscriptionId: subId,
        userId,
        planKey,
        status: "active",
        currentPeriodEnd: toDate(sub?.current_end),
        eventAt,
      });

      const paidCount = typeof sub?.paid_count === "number" ? sub.paid_count : 0;
      if (event.event === "subscription.charged" && paidCount > 1) {
        await sendPaymentEmail(db, env, { kind: "subscription_renewed", userId, planKey });
      } else if (!existing) {
        await sendPaymentEmail(db, env, { kind: "subscription_started", userId, planKey });
      }
      return;
    }

    case "subscription.pending":
    case "subscription.halted": {
      const subId = typeof sub?.id === "string" ? sub.id : "";
      if (!subId) return;
      const existing = await getSubscriptionByProviderId(db, subId);
      if (!existing) return;
      await setSubscriptionStatus(db, subId, "past_due", { eventAt });
      await sendPaymentEmail(db, env, {
        kind: "payment_failed",
        userId: existing.userId,
        planKey: existing.planKey,
      });
      return;
    }

    // Plan / quantity / schedule change applied.
    case "subscription.updated": {
      const subId = typeof sub?.id === "string" ? sub.id : "";
      if (!subId) return;
      const existing = await getSubscriptionByProviderId(db, subId);
      if (!existing) return;
      const planKey =
        planKeyForProviderPlanId("razorpay", typeof sub?.plan_id === "string" ? sub.plan_id : "") ||
        existing.planKey;
      await upsertSubscription(db, {
        provider: "razorpay",
        providerSubscriptionId: subId,
        userId: existing.userId,
        planKey,
        status: existing.status as "trialing" | "active" | "past_due" | "canceled" | "expired",
        currentPeriodEnd: toDate(sub?.current_end),
        eventAt,
      });
      return;
    }

    case "subscription.cancelled": {
      const subId = typeof sub?.id === "string" ? sub.id : "";
      if (!subId) return;
      const existing = await getSubscriptionByProviderId(db, subId);
      await setSubscriptionStatus(db, subId, "canceled", { eventAt });
      if (existing) {
        await sendPaymentEmail(db, env, {
          kind: "subscription_canceled",
          userId: existing.userId,
          planKey: existing.planKey,
        });
      }
      return;
    }

    case "subscription.completed": {
      const subId = typeof sub?.id === "string" ? sub.id : "";
      if (!subId) return;
      await setSubscriptionStatus(db, subId, "expired", { eventAt });
      return;
    }

    default:
      return;
  }
}

function toDate(v: unknown): Date | null {
  if (v == null) return null;
  if (typeof v === "number") return new Date(v > 1e12 ? v : v * 1000);
  if (typeof v === "string") {
    const t = Date.parse(v);
    return Number.isNaN(t) ? null : new Date(t);
  }
  return null;
}
