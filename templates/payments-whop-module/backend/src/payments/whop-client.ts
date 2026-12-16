// Plain fetch() against Whop's REST API — no @whop/sdk. Same reasoning
// as email/client.ts: a raw fetch() call is guaranteed
// Workers-compatible, where an SDK might carry Node-oriented
// dependencies that aren't. Signature verification below uses Web
// Crypto (crypto.subtle), which Workers supports natively — no
// Node `crypto` import either.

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

export type WhopEnv = {
  WHOP_API_KEY?: string;
  WHOP_WEBHOOK_SECRET?: string;
};

const WHOP_API_BASE = "https://api.whop.com/api/v1";

export type CreateCheckoutSessionArgs = {
  // An existing plan's id, created ahead of time in the Whop
  // dashboard (Products > your product > Pricing) — this module
  // doesn't create plans, only checkout links for ones that already
  // exist. See docs/AGENT_RULES.md for where to find it.
  planId: string;
  redirectUrl?: string;
  metadata?: Record<string, string>;
};

export type CheckoutSession = {
  id: string;
  purchaseUrl: string;
};

// Returns null (never throws) if WHOP_API_KEY isn't configured yet or
// Whop's API errors — same fail-soft shape as sendEmail(), but the
// caller (routes.ts) turns a null into a real 503 response rather than
// silently logging and returning 200, since a checkout request needs
// the client to actually know it can't proceed (unlike a
// fire-and-forget notification email).
export async function createCheckoutSession(
  env: WhopEnv,
  args: CreateCheckoutSessionArgs
): Promise<CheckoutSession | null> {
  if (!env.WHOP_API_KEY) {
    console.log(`[payments] WHOP_API_KEY not configured — can't create a checkout session for plan ${args.planId}.`);
    return null;
  }

  try {
    const res = await fetch(`${WHOP_API_BASE}/checkout_configurations`, {
      signal: AbortSignal.timeout(10_000),
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.WHOP_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        // Required by Whop's checkout_configurations endpoint — a
        // `const` on their side, only ever "payment" for a plan-based
        // checkout (the "setup" variant is a different flow). Hardcoded,
        // not caller-controlled; step 4 (subscriptions) makes it a
        // parameter if a setup-mode flow is ever needed.
        mode: "payment",
        plan_id: args.planId,
        redirect_url: args.redirectUrl,
        metadata: args.metadata,
      }),
    });
    if (!res.ok) {
      console.error(`[payments] Whop checkout_configurations error ${res.status}: ${await errorSummary(res)}`);
      return null;
    }
    const data = (await res.json()) as { id: string; purchase_url: string };
    return { id: data.id, purchaseUrl: data.purchase_url };
  } catch (err) {
    console.error(`[payments] Failed to reach Whop: ${String(err)}`);
    return null;
  }
}

// Cancels a membership (Whop's subscription object). `mode`:
//   "at_period_end" — keep access until renewal_period_end, then stop
//                     (sets cancel_at_period_end: true). The default.
//   "immediate"     — revoke access now.
// Returns true on success. Fails soft (false, never throws) — the caller
// (routes.ts /subscription/cancel) reports a generic failure and the
// real state change lands via the membership.deactivated /
// cancel_at_period_end_changed webhook anyway.
export async function cancelMembership(
  env: WhopEnv,
  membershipId: string,
  mode: "at_period_end" | "immediate" = "at_period_end"
): Promise<boolean> {
  if (!env.WHOP_API_KEY) {
    console.log(`[payments] WHOP_API_KEY not configured — can't cancel membership ${membershipId}.`);
    return false;
  }
  try {
    const res = await fetch(`${WHOP_API_BASE}/memberships/${membershipId}/cancel`, {
      signal: AbortSignal.timeout(10_000),
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.WHOP_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ cancellation_mode: mode }),
    });
    if (!res.ok) {
      console.error(`[payments] Whop cancel membership error ${res.status}: ${await errorSummary(res)}`);
      return false;
    }
    return true;
  } catch (err) {
    console.error(`[payments] Failed to reach Whop: ${String(err)}`);
    return false;
  }
}

// Fetches a membership's current state — used to reconcile against the
// webhook stream if it's ever doubted. Returns null (never throws) if
// the key is unset or Whop errors.
export async function getMembership(
  env: WhopEnv,
  membershipId: string
): Promise<Record<string, unknown> | null> {
  if (!env.WHOP_API_KEY) return null;
  try {
    const res = await fetch(`${WHOP_API_BASE}/memberships/${membershipId}`, {
      signal: AbortSignal.timeout(10_000),
      headers: { Authorization: `Bearer ${env.WHOP_API_KEY}` },
    });
    if (!res.ok) {
      console.error(`[payments] Whop get membership error ${res.status}: ${await errorSummary(res)}`);
      return null;
    }
    return (await res.json()) as Record<string, unknown>;
  } catch (err) {
    console.error(`[payments] Failed to reach Whop: ${String(err)}`);
    return null;
  }
}

// Signature verification per Whop's own docs
// (docs.whop.com/developer/guides/webhooks): the four headers below
// are frozen across API versions. Whop signs
// `{webhook-id}.{webhook-timestamp}.{raw body}` with HMAC-SHA256
// using WHOP_WEBHOOK_SECRET's raw bytes AS GIVEN (the `ws_...` string
// itself, not base64-decoded, not stripped of its prefix) as the key,
// and sends the result base64-encoded in the `webhook-signature`
// header as `v1,<signature>`.
//
// The raw request body — not a re-serialized JSON.stringify of the
// parsed object — must be what gets signed here; the caller (routes.ts)
// is responsible for reading it as text before parsing, in that order.
const MAX_WEBHOOK_AGE_SECONDS = 5 * 60;

export type WhopWebhookHeaders = {
  id: string | null;
  timestamp: string | null;
  signature: string | null;
};

export async function verifyWhopWebhook(
  env: WhopEnv,
  headers: WhopWebhookHeaders,
  rawBody: string
): Promise<boolean> {
  // Never treat an unverifiable request as valid — if the secret isn't
  // configured yet, every webhook gets rejected (401) rather than
  // silently accepted. Unlike sendEmail()'s log-and-continue fallback,
  // this is an inbound trust boundary: "log it and pretend it
  // verified" would mean processing unauthenticated webhook bodies.
  if (!env.WHOP_WEBHOOK_SECRET) return false;
  if (!headers.id || !headers.timestamp || !headers.signature) return false;

  const timestampSeconds = Number(headers.timestamp);
  if (!Number.isFinite(timestampSeconds)) return false;
  // Rejects both a stale replayed request and a clock-skewed one in
  // either direction, per Whop's own guidance.
  if (Math.abs(Date.now() / 1000 - timestampSeconds) > MAX_WEBHOOK_AGE_SECONDS) return false;

  const signedContent = `${headers.id}.${headers.timestamp}.${rawBody}`;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(env.WHOP_WEBHOOK_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signatureBytes = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(signedContent));
  const expected = base64Encode(signatureBytes);

  // `webhook-signature` is documented as a single "v1,<sig>" value,
  // but Svix-style webhook conventions (which Whop's header names
  // otherwise match exactly) allow more than one space-separated
  // entry during secret rotation — checking all of them costs nothing
  // and avoids a hard break if Whop ever sends more than one.
  for (const candidate of headers.signature.split(" ")) {
    const [version, sig] = candidate.split(",");
    if (version !== "v1" || !sig) continue;
    if (timingSafeEqual(sig, expected)) return true;
  }
  return false;
}

function base64Encode(bytes: ArrayBuffer): string {
  let binary = "";
  for (const byte of new Uint8Array(bytes)) binary += String.fromCharCode(byte);
  return btoa(binary);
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
