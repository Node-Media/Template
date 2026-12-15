// Better Auth's rate limiter defaults to in-memory storage. In
// Cloudflare Workers each request can land in a fresh isolate, so that
// default is effectively a no-op in production (it can look fine under
// `wrangler dev`, a single long-lived process). This backs ONLY the rate
// limiter with KV, via `rateLimit.customStorage` in auth.ts.
//
// Sessions and one-time codes (email OTP / verification values) are
// deliberately NOT stored here: they live in Postgres (the `session` and
// `verification` tables), because they need atomic consume/revoke
// semantics and immediate revocation, which KV can't give — it has no
// atomic operations and is eventually consistent across locations.
//
// Caveat for the counters themselves: `consume` below is a best-effort
// get-then-put. Under a tight concurrent burst against one key, a few
// requests can slip past the limit, and counters can lag between
// Cloudflare locations. That's an accepted trade-off for abuse
// throttling; if you need hard guarantees, back this with a Durable
// Object (or Better Auth's `storage: "database"`) instead.
//
// KV rejects any expirationTtl below 60s. Better Auth passes its own
// per-route windows (e.g. a shorter one on sign-in), so clamp up: the
// entry just outlives its window slightly, which only ever makes
// KV garbage collection lazier, never the limit looser — the reset
// decision is made from `resetAt`, not the KV TTL.
const KV_MIN_TTL_SECONDS = 60;

type RateLimitStorage = {
  consume: (
    key: string,
    rule: { window: number; max: number }
  ) => Promise<{ allowed: boolean; retryAfter: number | null }>;
};

export function createKvRateLimitStorage(kv: KVNamespace): RateLimitStorage {
  return {
    // Fixed window, not sliding: the window's reset time is stored with
    // the count and never pushed back by later requests. (Re-putting
    // with a fresh TTL on every call would make the window slide, so an
    // IP with steady traffic — an office behind one NAT — would be
    // locked out indefinitely.)
    async consume(key, rule) {
      const now = Date.now();
      const windowMs = rule.window * 1000;

      let entry: { count: number; resetAt: number } | null = null;
      const raw = await kv.get(key);
      if (raw) {
        try {
          const parsed = JSON.parse(raw);
          if (typeof parsed?.count === "number" && typeof parsed?.resetAt === "number") entry = parsed;
        } catch {
          // Unparseable — start a fresh window.
        }
      }
      if (!entry || now >= entry.resetAt) entry = { count: 0, resetAt: now + windowMs };

      if (entry.count >= rule.max) {
        // Already at the limit: don't write (no point extending anything).
        return { allowed: false, retryAfter: Math.max(Math.ceil((entry.resetAt - now) / 1000), 1) };
      }

      entry.count += 1;
      await kv.put(key, JSON.stringify(entry), {
        expirationTtl: Math.max(Math.ceil((entry.resetAt - now) / 1000), KV_MIN_TTL_SECONDS),
      });
      return { allowed: true, retryAfter: null };
    },
  };
}
