import { eq } from "drizzle-orm";
import type { Db } from "../db/client";
import { subscription, purchase } from "../db/schema";

export type Provider = "whop" | "razorpay";

// Normalized, provider-independent subscription lifecycle. Whop's
// (active / trialing / past_due / canceled / expired / ...) and
// Razorpay's (authenticated / active / pending / halted / cancelled /
// completed) each map onto these five in the webhook handlers. The
// entitlement layer treats the first three as "currently entitled".
export type SubStatus = "trialing" | "active" | "past_due" | "canceled" | "expired";

export const ENTITLED_STATUSES: SubStatus[] = ["trialing", "active", "past_due"];

type UpsertSubArgs = {
  provider: Provider;
  providerSubscriptionId: string;
  userId: string;
  planKey: string;
  status: SubStatus;
  // undefined  = "this event carries no period info, leave the column alone"
  // null       = "explicitly clear it"
  // Date       = "set it"
  currentPeriodEnd?: Date | null;
  cancelAtPeriodEnd?: boolean;
};

// Insert-or-update keyed on providerSubscriptionId (its UNIQUE column),
// so a redelivered webhook — or activated/charged/cancelled arriving out
// of order — converges instead of erroring or duplicating rows.
export async function upsertSubscription(db: Db, args: UpsertSubArgs): Promise<void> {
  const now = new Date();
  await db
    .insert(subscription)
    .values({
      id: crypto.randomUUID(),
      userId: args.userId,
      provider: args.provider,
      providerSubscriptionId: args.providerSubscriptionId,
      planKey: args.planKey,
      status: args.status,
      currentPeriodEnd: args.currentPeriodEnd ?? null,
      cancelAtPeriodEnd: args.cancelAtPeriodEnd ?? false,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: subscription.providerSubscriptionId,
      set: {
        planKey: args.planKey,
        status: args.status,
        ...(args.currentPeriodEnd !== undefined
          ? { currentPeriodEnd: args.currentPeriodEnd }
          : {}),
        ...(args.cancelAtPeriodEnd !== undefined
          ? { cancelAtPeriodEnd: args.cancelAtPeriodEnd }
          : {}),
        updatedAt: now,
      },
    });
}

// A bare status transition (cancellation, payment failure, expiry) — no
// plan change. No-ops if we've never recorded the subscription.
export async function setSubscriptionStatus(
  db: Db,
  providerSubscriptionId: string,
  status: SubStatus,
  extra?: { currentPeriodEnd?: Date | null }
): Promise<void> {
  await db
    .update(subscription)
    .set({
      status,
      ...(extra?.currentPeriodEnd !== undefined
        ? { currentPeriodEnd: extra.currentPeriodEnd }
        : {}),
      updatedAt: new Date(),
    })
    .where(eq(subscription.providerSubscriptionId, providerSubscriptionId));
}

export async function setCancelAtPeriodEnd(
  db: Db,
  providerSubscriptionId: string,
  value: boolean
): Promise<void> {
  await db
    .update(subscription)
    .set({ cancelAtPeriodEnd: value, updatedAt: new Date() })
    .where(eq(subscription.providerSubscriptionId, providerSubscriptionId));
}

export async function getSubscriptionByProviderId(db: Db, providerSubscriptionId: string) {
  const [row] = await db
    .select()
    .from(subscription)
    .where(eq(subscription.providerSubscriptionId, providerSubscriptionId))
    .limit(1);
  return row ?? null;
}

// The subscription a billing UI should show for a user: the most
// recently updated one that still grants access, else the most recent of
// any status, else null.
export async function getActiveSubscriptionForUser(db: Db, userId: string) {
  const rows = await db.select().from(subscription).where(eq(subscription.userId, userId));
  if (rows.length === 0) return null;
  const byRecent = (a: typeof rows[number], b: typeof rows[number]) =>
    b.updatedAt.getTime() - a.updatedAt.getTime();
  const entitled = rows
    .filter((r) => (ENTITLED_STATUSES as string[]).includes(r.status))
    .sort(byRecent);
  return entitled[0] ?? rows.slice().sort(byRecent)[0];
}

type RecordPurchaseArgs = {
  provider: Provider;
  providerPaymentId: string;
  userId: string;
  planKey?: string | null;
  providerReferenceId?: string | null;
  amount?: number | null;
  currency?: string | null;
};

// Idempotent one-time purchase record, keyed on providerPaymentId
// (UNIQUE). Returns true only when THIS call inserted the row — i.e. the
// first time this payment is being fulfilled, so the caller should grant
// access / send the receipt. Returns false for a redelivered webhook.
export async function recordPurchase(db: Db, args: RecordPurchaseArgs): Promise<boolean> {
  const [inserted] = await db
    .insert(purchase)
    .values({
      id: crypto.randomUUID(),
      userId: args.userId,
      provider: args.provider,
      providerPaymentId: args.providerPaymentId,
      providerReferenceId: args.providerReferenceId ?? null,
      planKey: args.planKey ?? null,
      amount: args.amount ?? null,
      currency: args.currency ?? null,
      status: "completed",
    })
    .onConflictDoNothing({ target: purchase.providerPaymentId })
    .returning();
  return !!inserted;
}

export async function getPurchasesForUser(db: Db, userId: string) {
  return db.select().from(purchase).where(eq(purchase.userId, userId));
}
