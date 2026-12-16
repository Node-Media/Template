import { createMiddleware } from "hono/factory";
import { eq } from "drizzle-orm";
import type { Db } from "../db/client";
import { getDb } from "../db/client";
import { getAuth, type AuthEnv } from "../auth/auth";
import { subscription, purchase } from "../db/schema";
import { getPlan } from "./plans";
import { ENTITLED_STATUSES } from "./subscription-store";
import { hasSessionCookie } from "../auth/throttle";

// Slack past currentPeriodEnd for renewal webhooks that arrive a little
// late (and the documented past_due grace period).
const PERIOD_GRACE_MS = 3 * 24 * 60 * 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;
// Unknown interval is treated as monthly — the shorter, safer assumption.
function intervalMs(interval: "monthly" | "yearly" | undefined): number {
  return interval === "yearly" ? 366 * DAY_MS : 31 * DAY_MS;
}

// The capability strings a user currently holds, unioned across:
//   - every subscription row whose status still grants access
//     (trialing / active / past_due — past_due is a deliberate grace
//     period; a failed renewal shouldn't cut access the same day)
//   - every completed one-time purchase
// What a capability string means is entirely up to the app — this layer
// just resolves plan keys to the `entitlements` arrays in plans.ts.
export async function getEntitlements(db: Db, userId: string): Promise<string[]> {
  const grants = new Set<string>();

  const subs = await db.select().from(subscription).where(eq(subscription.userId, userId));
  for (const s of subs) {
    if (!(ENTITLED_STATUSES as string[]).includes(s.status)) continue;
    // Backstop for a missed expiry/deactivation webhook: access ends once
    // the paid period (plus a grace window) has passed, even if the
    // status column never moved. When the provider never reported a
    // period end (null), don't grant access forever: fall back to "one
    // plan interval after we last heard from the provider about this
    // subscription" — renewals refresh updatedAt, so a healthy
    // subscription never hits it.
    const plan = getPlan(s.planKey);
    const paidUntil = s.currentPeriodEnd
      ? s.currentPeriodEnd.getTime()
      : s.updatedAt.getTime() + intervalMs(plan?.price.interval);
    if (paidUntil + PERIOD_GRACE_MS < Date.now()) continue;
    for (const e of getPlan(s.planKey)?.entitlements ?? []) grants.add(e);
  }

  const buys = await db.select().from(purchase).where(eq(purchase.userId, userId));
  for (const b of buys) {
    if (b.status !== "completed" || !b.planKey) continue;
    for (const e of getPlan(b.planKey)?.entitlements ?? []) grants.add(e);
  }

  return [...grants];
}

export async function hasEntitlement(db: Db, userId: string, key: string): Promise<boolean> {
  return (await getEntitlements(db, userId)).includes(key);
}

// Route guard. In a generated app:
//   import { requireEntitlement } from "./payments/entitlements";
//   app.get("/api/pro-thing", requireEntitlement("pro"), (c) => { ... })
// 401 when not signed in, 403 when signed in without the capability.
export function requireEntitlement(key: string) {
  return createMiddleware<{ Bindings: AuthEnv }>(async (c, next) => {
    if (!hasSessionCookie(c.req.raw.headers)) return c.json({ error: "Unauthorized" }, 401);
    const db = getDb(c.env);
    const auth = getAuth(c.env, db);
    const session = await auth.api.getSession({ headers: c.req.raw.headers });
    if (!session) return c.json({ error: "Unauthorized" }, 401);
    if (!(await hasEntitlement(db, session.user.id, key))) {
      return c.json({ error: `Requires the "${key}" entitlement` }, 403);
    }
    await next();
  });
}
