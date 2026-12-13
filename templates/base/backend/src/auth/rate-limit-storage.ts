import type { SecondaryStorage } from "better-auth";

// Better Auth's rate limiter defaults to enabled-in-production +
// in-memory storage. In Cloudflare Workers, each request can run in a
// fresh isolate, so in-memory storage doesn't reliably share state
// across requests — the default limiter is effectively a no-op in
// production (it can look like it works under `wrangler dev`, since
// that's a single long-lived process). This backs it with KV instead.
//
// Caveat: KV has no native atomic increment, so `increment` here is a
// best-effort get-then-put — under a very tight concurrent burst to
// the same key, a few requests could slip past the limit. That's an
// acceptable trade-off for auth-endpoint rate limiting; if you need
// hard atomicity, back this with a Durable Object instead.
// KV rejects any expirationTtl below 60s. Better Auth calls
// increment()/set() with its own per-route windows internally (e.g.
// a stricter, shorter window on sign-in specifically) regardless of
// the global `rateLimit.window` config, so those calls can arrive
// with a ttl under 60 — clamping up is safe (the entry just outlives
// its window slightly, making the limit marginally stricter, never
// looser) and avoids a hard KV error that would otherwise 500 the
// whole request.
const KV_MIN_TTL_SECONDS = 60;

export function createKvSecondaryStorage(kv: KVNamespace): SecondaryStorage {
  return {
    get: (key) => kv.get(key),
    getAndDelete: async (key) => {
      const value = await kv.get(key);
      if (value !== null) await kv.delete(key);
      return value;
    },
    // Fixed window, not sliding: the window's reset time is stored with
    // the count and never pushed back by later requests. (Re-putting
    // with a fresh expirationTtl on every call — the obvious version —
    // makes the window slide: as long as one request arrives per
    // window, the counter never expires and keeps climbing, so an IP
    // with steady traffic — an office behind one NAT — ends up locked
    // out indefinitely.) The KV TTL is only garbage collection; the
    // reset decision is made from `resetAt`.
    increment: async (key, ttl) => {
      const now = Date.now();
      const windowMs = ttl * 1000;
      let entry: { count: number; resetAt: number } | null = null;
      const raw = await kv.get(key);
      if (raw) {
        try {
          const parsed = JSON.parse(raw);
          if (typeof parsed?.count === "number" && typeof parsed?.resetAt === "number") entry = parsed;
        } catch {
          // Unparseable (e.g. a plain number written by an older version
          // of this file) — start a fresh window.
        }
      }
      if (!entry || now >= entry.resetAt) entry = { count: 0, resetAt: now + windowMs };
      entry.count += 1;
      await kv.put(key, JSON.stringify(entry), {
        expirationTtl: Math.max(Math.ceil((entry.resetAt - now) / 1000), KV_MIN_TTL_SECONDS),
      });
      return entry.count;
    },
    set: (key, value, ttl) =>
      kv.put(
        key,
        value,
        ttl ? { expirationTtl: Math.max(ttl, KV_MIN_TTL_SECONDS) } : undefined
      ),
    delete: (key) => kv.delete(key),
  };
}
