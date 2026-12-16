import type { Db } from "../db/client";
import { getPlan, planKeyForProviderPlanId } from "./plans";
import {
  upsertSubscription,
  setSubscriptionStatus,
  setCancelAtPeriodEnd,
  getSubscriptionByProviderId,
  isStaleEvent,
  recordPurchase,
} from "./subscription-store";
import { sendPaymentEmail, type PaymentEmailEnv } from "./emails";
import { cancelMembership, type WhopEnv } from "./whop-client";

export type WhopWebhookEvent = {
  id: string;
  type: string;
  // ISO time the provider emitted the event, when present in the payload.
  timestamp?: string;
  data?: Record<string, any>;
};

type HandlerEnv = WhopEnv & PaymentEmailEnv;

// Applies a verified, deduped Whop webhook to the subscription /
// purchase tables. Called from routes.ts AFTER the event id is committed
// to webhook_event, and wrapped in try/catch there — so a throw here is
// logged, not retried into a loop (Whop's redelivery hits the dedup and
// skips).
//
// ============================================================
// Whop currently ships TWO webhook generations with different event
// names. This handles the newer Payments-API names:
//   membership.activated / membership.deactivated /
//   membership.cancel_at_period_end_changed / invoice.paid /
//   payment.succeeded / payment.failed / invoice.past_due
// If your dashboard's webhook lists the legacy App-API actions instead
// (membership.went_valid / membership.went_invalid / payment.succeeded),
// rename the `case` labels below to match — the field names inside
// `data` are close enough that the bodies mostly still apply. See
// docs/AGENT_RULES.md.
// ============================================================
export async function applyWhopWebhookEvent(
  db: Db,
  env: HandlerEnv,
  event: WhopWebhookEvent,
  // When the PROVIDER says the event happened (see eventTime() in
  // routes.ts). Orders writes per membership: an older event that arrives
  // late (an "activated"/"invoice.paid" after a "deactivated") is dropped
  // instead of overwriting newer state or re-sending its email.
  eventAt?: Date
): Promise<void> {
  const data = event.data ?? {};
  const metadata: Record<string, string> = (data.metadata as Record<string, string>) ?? {};

  switch (event.type) {
    // A membership became active — new subscription OR a reactivation.
    case "membership.activated": {
      const membershipId = str(data.id);
      const userId = metadata.userId;
      if (!membershipId || !userId) return;
      const planKey =
        metadata.planKey ||
        planKeyForProviderPlanId("whop", str(data.plan_id) || str(data.plan?.id)) ||
        "";
      if (!planKey) return;

      const known = await getSubscriptionByProviderId(db, membershipId);
      if (isStaleEvent(known, eventAt)) return;
      const isNew = !known;
      await upsertSubscription(db, {
        provider: "whop",
        providerSubscriptionId: membershipId,
        userId,
        planKey,
        status: "active",
        currentPeriodEnd: toDate(data.renewal_period_end),
        cancelAtPeriodEnd: !!data.cancel_at_period_end,
        eventAt,
      });

      // Plan change (see whop-client.ts + AGENT_RULES): a change-plan
      // checkout carries the id of the membership it replaces so we can
      // retire it once the new one is live.
      const supersedes = metadata.supersedes;
      if (supersedes && supersedes !== membershipId) {
        await cancelMembership(env, supersedes, "immediate");
        await setSubscriptionStatus(db, supersedes, "canceled", { eventAt });
      }

      if (isNew) await sendPaymentEmail(db, env, { kind: "subscription_started", userId, planKey });
      return;
    }

    // A renewal invoice was paid.
    case "invoice.paid": {
      const membershipId =
        str(data.membership_id) || str(data.membership?.id) || str(data.membership);
      if (!membershipId) return;
      const existing = await getSubscriptionByProviderId(db, membershipId);
      if (!existing || isStaleEvent(existing, eventAt)) return;
      await setSubscriptionStatus(db, membershipId, "active", {
        currentPeriodEnd: toDate(data.period_end ?? data.renewal_period_end),
        eventAt,
      });
      await sendPaymentEmail(db, env, {
        kind: "subscription_renewed",
        userId: existing.userId,
        planKey: existing.planKey,
      });
      return;
    }

    // A one-off payment succeeded. Subscription first/renewal payments
    // are handled via membership.activated / invoice.paid above — here
    // we only fulfil one_time plans.
    case "payment.succeeded": {
      const planKey = metadata.planKey;
      const userId = metadata.userId;
      const paymentId = str(data.id);
      if (!planKey || !userId || !paymentId) return;
      const plan = getPlan(planKey);
      if (!plan || plan.kind !== "one_time") return;

      const inserted = await recordPurchase(db, {
        provider: "whop",
        providerPaymentId: paymentId,
        userId,
        planKey,
        providerReferenceId:
          str(data.membership_id) || str(data.checkout_configuration_id) || null,
        amount: whopAmountMinorUnits(data),
        currency: str(data.currency) || null,
      });
      if (inserted) {
        await sendPaymentEmail(db, env, {
          kind: "purchase_completed",
          userId,
          planKey,
          amount: whopAmountMinorUnits(data),
          currency: str(data.currency) || null,
        });
      }
      return;
    }

    case "payment.failed":
    case "invoice.past_due": {
      const membershipId =
        str(data.membership_id) ||
        str(data.membership?.id) ||
        str(data.membership) ||
        str(data.id);
      if (!membershipId) return;
      const existing = await getSubscriptionByProviderId(db, membershipId);
      if (!existing || isStaleEvent(existing, eventAt)) return;
      await setSubscriptionStatus(db, membershipId, "past_due", { eventAt });
      await sendPaymentEmail(db, env, {
        kind: "payment_failed",
        userId: existing.userId,
        planKey: existing.planKey,
      });
      return;
    }

    case "membership.cancel_at_period_end_changed": {
      const membershipId = str(data.id);
      if (!membershipId) return;
      if (isStaleEvent(await getSubscriptionByProviderId(db, membershipId), eventAt)) return;
      await setCancelAtPeriodEnd(db, membershipId, !!data.cancel_at_period_end, eventAt);
      return;
    }

    case "membership.deactivated": {
      const membershipId = str(data.id);
      if (!membershipId) return;
      const existing = await getSubscriptionByProviderId(db, membershipId);
      if (isStaleEvent(existing, eventAt)) return;
      await setSubscriptionStatus(db, membershipId, data.status === "expired" ? "expired" : "canceled", {
        eventAt,
      });
      if (existing) {
        await sendPaymentEmail(db, env, {
          kind: "subscription_canceled",
          userId: existing.userId,
          planKey: existing.planKey,
        });
      }
      return;
    }

    default:
      return;
  }
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

// Whop reports payment amounts differently across API generations — the
// newer Payments API uses minor units, the legacy one uses a decimal in
// the currency's major unit (`final_amount`). Best-effort; the stored
// value is display-only.
function whopAmountMinorUnits(data: Record<string, any>): number | null {
  if (typeof data.amount === "number") return Math.round(data.amount);
  if (typeof data.final_amount === "number") return Math.round(data.final_amount * 100);
  if (typeof data.subtotal === "number") return Math.round(data.subtotal * 100);
  return null;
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
