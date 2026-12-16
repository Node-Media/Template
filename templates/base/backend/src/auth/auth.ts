import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import type { Db } from "../db/client";
import * as schema from "../db/schema";
import { createRateLimitStorage } from "./rate-limit-storage";
import type { EmailEnv } from "../email/client";
// @auth:email-otp:start
import { emailOtpPlugin, emailOtpThrottlePlugin } from "./email-otp";
// @auth:email-otp:end

export type AuthEnv = {
  DATABASE_URL: string;
  // Present only if a [[hyperdrive]] binding exists in wrangler.toml
  // (see the comment on getDb() in db/client.ts for why this matters
  // for latency). Optional so the app still runs against DATABASE_URL
  // directly if Hyperdrive isn't set up yet.
  HYPERDRIVE?: { connectionString: string };
  // @auth:google:start
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  // @auth:google:end
  BETTER_AUTH_SECRET: string;
  FRONTEND_URL: string;
  BACKEND_URL: string;
  RATE_LIMIT_KV: KVNamespace;
  // Email provider config (RESEND_API_KEY, or the Cloudflare EMAIL
  // binding, plus EMAIL_FROM) — shape depends on which version of
  // email/client.ts this project shipped with.
} & EmailEnv;

// Same per-request rule as db/client.ts (Bug 1): Better Auth wraps the
// Drizzle client, so it must also be built fresh per request rather
// than cached at module scope.
//
// `db` is passed in rather than built here from env.DATABASE_URL so
// that a route handler needing both auth *and* its own queries (see
// the tenant module's org routes) can call getDb() exactly once and
// share the same connection — each getDb() call opens a brand-new
// Postgres connection, and against a serverless/pooled Postgres like
// Neon, connection setup — not query time — is what dominates
// latency. Opening two or three of them per request compounds fast.
export function getAuth(env: AuthEnv, db: Db) {
  return betterAuth({
    database: drizzleAdapter(db, {
      provider: "pg",
      schema,
    }),
    secret: env.BETTER_AUTH_SECRET,
    baseURL: env.BACKEND_URL,
    trustedOrigins: [env.FRONTEND_URL],
    // @auth:email-otp:start
    // The email-otp plugin also exposes POST /email-otp/check-verification-otp,
    // which validates a code WITHOUT consuming it, and whose attempt
    // counter is a plain read-then-update (not atomic): concurrent calls
    // can all pass the attempt check and test many guesses against one
    // code. Nothing in this template uses it (sign-in goes through
    // /sign-in/email-otp, which consumes the code atomically), so turn it off.
    disabledPaths: ["/email-otp/check-verification-otp"],
    // @auth:email-otp:end
    // No `secondaryStorage` on purpose: with it configured Better Auth
    // moves sessions AND verification values (email codes) out of
    // Postgres into that store. KV can't consume a one-time code
    // atomically or revoke a session immediately, so sessions and codes
    // stay in the `session` / `verification` tables.
    //
    // Only the rate limiter uses KV (see rate-limit-storage.ts): the
    // default in-memory store is a no-op across Workers isolates. KV's
    // minimum TTL is 60s, so the window can't go below that.
    rateLimit: {
      enabled: true,
      window: 60,
      max: 30,
      customStorage: createRateLimitStorage(env.RATE_LIMIT_KV, db),
    },
    // @auth:google:start
    socialProviders: {
      google: {
        clientId: env.GOOGLE_CLIENT_ID,
        clientSecret: env.GOOGLE_CLIENT_SECRET,
      },
    },
    // @auth:google:end
    // Sessions are HTTP-only cookies, backend-only. Never expose the
    // session token to frontend JS or suggest localStorage/sessionStorage.
    //
    // cookieCache is OFF: it would keep honouring a signed-out / revoked /
    // deleted-user session from the cookie alone for up to `maxAge`. With
    // it off every getSession() checks Postgres, so revocation is
    // immediate. The cost is one database round trip per authenticated
    // request; if that latency matters more to you than instant
    // revocation, enable it with a short maxAge (e.g. 60s).
    session: {
      cookieCache: {
        enabled: false,
      },
    },
    advanced: {
      // Cloudflare puts the real client IP in cf-connecting-ip. Without
      // this, Better Auth can't resolve an IP on Workers and every
      // rate limit (incl. email-code sends, 3/min) collapses into ONE
      // bucket shared by all users — one person could lock everyone
      // out. (`wrangler dev` sets it too, to your local address.)
      ipAddress: {
        ipAddressHeaders: ["cf-connecting-ip"],
      },
      useSecureCookies: true,
      defaultCookieAttributes: {
        httpOnly: true,
        sameSite: "lax",
        secure: true,
      },
    },
    plugins: [
      // @auth:email-otp:start
      // Email-code sign-in — see ./email-otp.ts.
      emailOtpPlugin(env),
      emailOtpThrottlePlugin(db),
      // @auth:email-otp:end
    ],
  });
}

export type Auth = ReturnType<typeof getAuth>;
