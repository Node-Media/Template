import { Hono } from "hono";
import { getAuth, type AuthEnv } from "../auth/auth";
import { getDb } from "../db/client";
import { publicPlans } from "./plans";
import { getEntitlements } from "./entitlements";
import { getActiveSubscriptionForUser, getPurchasesForUser } from "./subscription-store";
import { hasSessionCookie } from "../auth/throttle";

// Provider-agnostic payment reads. Each provider's payments/routes.ts
// mounts this at the same base (`.route("/", commonPaymentsRoutes)`), so
// the frontend calls GET /api/payments/plans etc. identically regardless
// of which provider the project was scaffolded with. The provider-
// specific writes (/checkout, /verify, /subscription/*) live next to the
// mount in routes.ts.
export const commonPaymentsRoutes = new Hono<{ Bindings: AuthEnv }>()
  .get("/plans", (c) => c.json({ plans: publicPlans() }))
  .get("/subscription", async (c) => {
    if (!hasSessionCookie(c.req.raw.headers)) return c.json({ error: "Unauthorized" }, 401);
    const db = getDb(c.env);
    const auth = getAuth(c.env, db);
    const session = await auth.api.getSession({ headers: c.req.raw.headers });
    if (!session) return c.json({ error: "Unauthorized" }, 401);

    const sub = await getActiveSubscriptionForUser(db, session.user.id);
    const purchases = await getPurchasesForUser(db, session.user.id);
    return c.json({
      subscription: sub
        ? {
            planKey: sub.planKey,
            status: sub.status,
            // epoch ms (or null) — keeps the Hono RPC response type a
            // plain number the frontend can `new Date(...)` directly.
            currentPeriodEnd: sub.currentPeriodEnd ? sub.currentPeriodEnd.getTime() : null,
            cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
          }
        : null,
      purchases: purchases
        .filter((p) => p.status === "completed")
        .map((p) => ({
          planKey: p.planKey,
          amount: p.amount,
          currency: p.currency,
          createdAt: p.createdAt.getTime(),
        })),
    });
  })
  .get("/entitlements", async (c) => {
    if (!hasSessionCookie(c.req.raw.headers)) return c.json({ error: "Unauthorized" }, 401);
    const db = getDb(c.env);
    const auth = getAuth(c.env, db);
    const session = await auth.api.getSession({ headers: c.req.raw.headers });
    if (!session) return c.json({ error: "Unauthorized" }, 401);
    return c.json({ entitlements: await getEntitlements(db, session.user.id) });
  });
