import { betterAuth } from "better-auth";
import { organization } from "better-auth/plugins";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import type { Db } from "../db/client";
import * as schema from "../db/schema";
import { createRateLimitStorage } from "./rate-limit-storage";
import type { EmailEnv } from "../email/client";
// @auth:email-otp:start
import { emailOtpPlugin, emailOtpThrottlePlugin } from "./email-otp";
// @auth:email-otp:end
import { sendInvitationEmail } from "./invitation-email";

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
// `db` is passed in rather than built here from env.DATABASE_URL so a
// route handler needing both auth *and* its own queries (org lookups
// below) can call getDb() exactly once and share the same connection
// — each getDb() call opens a brand-new Postgres connection, and
// against a serverless/pooled Postgres like Neon, connection setup —
// not query time — is what dominates latency. This matters more here
// than in the base template: org routes routinely need auth plus one
// or two more queries in the same request.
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
    // stay in the `session` / `verification` tables. Session state
    // (including activeOrganizationId) is therefore in Postgres, but
    // still change it only through Better Auth's own APIs (e.g.
    // organization.setActive() on the frontend, see
    // frontend/src/routes/index.tsx) so its hooks and cookie handling run.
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
    // cookieCache is deliberately OFF here (unlike the base template):
    // it caches the whole session+user payload inside the signed
    // cookie itself, decoupled from the session store (Postgres) for up
    // to `maxAge`. With it on, switching orgs via
    // organization.setActive() followed by a reload can still read the
    // stale cached cookie instead of the session we just updated,
    // silently reproducing Bug 2 through a different mechanism. Every
    // getSession() call hits the session store instead; that's the
    // right trade-off for a multi-tenant app where "which org am I in"
    // must be correct on the very next request, not eventually
    // consistent for 5 minutes.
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
    // Org creation/membership/invitations. Switch orgs via the
    // plugin's own client-side organization.setActive() (never a
    // custom DB write — see the session comment above) and
    // always follow it with a full page reload (Bug 2): client-side
    // router navigation reads the stale in-memory session, and a
    // same-URL `location.href = location.href` reassignment is a
    // no-op in some browsers, so both leave stale org state on screen
    // even though the switch itself succeeded.
    //
    // Role-based access is the plugin's default: "owner" and "admin"
    // can invite/remove members and change roles, plain "member"
    // cannot — enforced server-side by the plugin itself (see
    // node_modules/better-auth/dist/plugins/organization/access/statement.mjs
    // if you need to customize it), not by any code in this template.
    //
    // sendInvitationEmail delegates to ./invitation-email.ts, which
    // sends through backend/src/email/client.ts — whichever provider
    // this project was scaffolded with, or a log-only version if none.
    // Unconfigured, the accept link is logged to the console, so
    // invites stay usable in local dev without anything extra set up.
    //
    // emailOtpPlugin (if present) is email-code sign-in — see
    // ./email-otp.ts.
    plugins: [
      organization({
        sendInvitationEmail: (data) => sendInvitationEmail(env, data),
      }),
      // @auth:email-otp:start
      emailOtpPlugin(env),
      emailOtpThrottlePlugin(db),
      // @auth:email-otp:end
    ],
  });
}

export type Auth = ReturnType<typeof getAuth>;
