import { Hono } from "hono";
import { eq } from "drizzle-orm";
import type { AuthEnv } from "../auth/auth";
import { getAuth } from "../auth/auth";
import { getDb } from "../db/client";
import { webhookEvent } from "../db/schema";
import { createCheckoutSession, cancelMembership, verifyWhopWebhook, type WhopEnv } from "./whop-client";
import { getPlan } from "./plans";
import { getActiveSubscriptionForUser } from "./subscription-store";
import { commonPaymentsRoutes } from "./common-routes";
import { applyWhopWebhookEvent, type WhopWebhookEvent } from "./webhook-handlers";
import type { PaymentEmailEnv } from "./emails";
import { hasSessionCookie, userAllowed } from "../auth/throttle";

type Bindings = AuthEnv & WhopEnv & PaymentEmailEnv;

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

// Deliberately tenant-mode-agnostic: this file is never duplicated into
// a tenant-specific variant (unlike storage/org-routes.ts). A payment is
// attributed to whichever user is signed in (metadata.userId), not an
// organization, so it works unmodified with or without the tenant
// module. Org-level billing is a later concern once that shape exists.
//
// Mounts under /api/payments:
//   GET  /plans, /subscription, /entitlements   (commonPaymentsRoutes)
//   POST /checkout               start a Whop hosted checkout for a plan
//   POST /subscription/cancel    cancel the caller's membership
//   POST /subscription/change    move to a different plan (new checkout +
//                                auto-cancel of the old membership once
//                                the replacement activates)
//   POST /webhook                verified + deduped Whop event stream —
//                                the source of truth for entitlements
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

    const body = await c.req
      .json<{ planKey?: string; redirectUrl?: string }>()
      .catch(() => null);
    const plan = body?.planKey ? getPlan(body.planKey) : undefined;
    if (!body?.planKey || !plan) return c.json({ error: "Unknown planKey" }, 400);
    if (!plan.whop?.planId) {
      // The plan exists but its Whop id hasn't been filled into plans.ts.
      return c.json({ error: `plans.ts has no Whop planId for "${body.planKey}"` }, 400);
    }

    // Post-payment redirect must stay on our own frontend — a
    // client-supplied URL elsewhere would be an open redirect.
    let redirectUrl: string | undefined;
    if (body.redirectUrl) {
      try {
        const target = new URL(body.redirectUrl);
        if (target.origin !== new URL(c.env.FRONTEND_URL).origin) throw new Error("origin");
        redirectUrl = target.toString();
      } catch {
        return c.json({ error: "redirectUrl must be on the app's own origin" }, 400);
      }
    }

    const checkout = await createCheckoutSession(c.env, {
      planId: plan.whop.planId,
      redirectUrl,
      metadata: { userId: session.user.id, planKey: body.planKey },
    });
    if (!checkout) return c.json({ error: "Payments aren't configured yet" }, 503);
    return c.json({ purchaseUrl: checkout.purchaseUrl });
  })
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
    if (!sub || sub.provider !== "whop") return c.json({ error: "No active subscription" }, 404);

    const ok = await cancelMembership(
      c.env,
      sub.providerSubscriptionId,
      body?.atPeriodEnd === false ? "immediate" : "at_period_end"
    );
    if (!ok) return c.json({ error: "Could not cancel with Whop" }, 502);
    // The row transitions on the resulting webhook.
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
    if (plan.kind !== "subscription") {
      return c.json({ error: "Can only change to a subscription plan" }, 400);
    }
    if (!plan.whop?.planId) {
      return c.json({ error: `plans.ts has no Whop planId for "${body.planKey}"` }, 400);
    }
    const current = await getActiveSubscriptionForUser(db, session.user.id);
    if (!current || current.provider !== "whop") {
      return c.json({ error: "No active subscription to change" }, 404);
    }

    // Whop's v1 API has no in-place plan swap. Start a checkout for the
    // new plan carrying the old membership id; webhook-handlers.ts
    // cancels the old membership when the new one activates.
    const checkout = await createCheckoutSession(c.env, {
      planId: plan.whop.planId,
      metadata: {
        userId: session.user.id,
        planKey: body.planKey,
        supersedes: current.providerSubscriptionId,
      },
    });
    if (!checkout) return c.json({ error: "Payments aren't configured yet" }, 503);
    return c.json({ purchaseUrl: checkout.purchaseUrl });
  })
  .post("/webhook", async (c) => {
    // Read as text FIRST — verifyWhopWebhook() signs the exact raw bytes
    // Whop sent, not a re-serialized JSON.stringify of the parsed body.
    // Size-capped: this runs pre-verification.
    const rawBody = await readWebhookBody(c.req.raw);
    if (rawBody === null) return c.json({ error: "Payload too large" }, 413);
    const verified = await verifyWhopWebhook(
      c.env,
      {
        id: c.req.header("webhook-id") ?? null,
        timestamp: c.req.header("webhook-timestamp") ?? null,
        signature: c.req.header("webhook-signature") ?? null,
      },
      rawBody
    );
    if (!verified) return c.json({ error: "Invalid signature" }, 401);

    let event: WhopWebhookEvent;
    try {
      event = JSON.parse(rawBody);
    } catch {
      return c.json({ error: "Malformed body" }, 400);
    }
    if (!event || typeof event.id !== "string" || !event.id || typeof event.type !== "string") {
      return c.json({ error: "Malformed event" }, 400);
    }

    // Idempotency: Whop delivers each event at least once. onConflictDoNothing
    // + checking the returned rows is atomic, unlike select-then-insert.
    const db = getDb(c.env);
    const [inserted] = await db
      .insert(webhookEvent)
      .values({ id: event.id, provider: "whop", type: event.type })
      .onConflictDoNothing({ target: webhookEvent.id })
      .returning();

    if (!inserted) {
      return c.json({ ok: true, duplicate: true });
    }

    // If the handler fails, un-record the event and return 500 so Whop
    // retries — otherwise a transient error would be deduped away and the
    // entitlement / email never applied. Handlers are idempotent.
    try {
      await applyWhopWebhookEvent(db, c.env, event, eventTime(event, c.req.header("webhook-timestamp")));
    } catch (err) {
      console.error(`[payments] whop handler error for ${event.type} (${event.id}): ${String(err)}`);
      await db
        .delete(webhookEvent)
        .where(eq(webhookEvent.id, event.id))
        .catch((e) => console.error(`[payments] could not release webhook event: ${String(e)}`));
      return c.json({ error: "Handler failed" }, 500);
    }

    return c.json({ ok: true });
  });

// Provider-side time of a Whop event, for per-membership ordering.
// Prefers the payload's own `timestamp`; falls back to the Standard
// Webhooks `webhook-timestamp` header (signed, and already checked
// against a replay window by verifyWhopWebhook). Clamped to "now" so a
// skewed clock can't pin a membership's lastEventAt in the future and
// freeze every later event.
function eventTime(event: WhopWebhookEvent, headerTs: string | undefined): Date | undefined {
  let t = typeof event.timestamp === "string" ? Date.parse(event.timestamp) : NaN;
  if (Number.isNaN(t) && headerTs && /^\d+$/.test(headerTs)) t = Number(headerTs) * 1000;
  if (Number.isNaN(t)) return undefined;
  return new Date(Math.min(t, Date.now()));
}
