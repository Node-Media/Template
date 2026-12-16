import { emailOTP } from "better-auth/plugins";
import { APIError, createAuthMiddleware } from "better-auth/api";
import type { BetterAuthPlugin } from "better-auth";
import type { Db } from "../db/client";
import { isLocalDev, sendEmail, type EmailEnv } from "../email/client";
import { consumeThrottle } from "./throttle";

// Email-code sign-in ("type your email, get a 6-digit code, no
// password"). Shared by base's and the tenant module's auth.ts so the
// two can't drift. Only present in projects scaffolded with the
// "Email code" sign-in method — the CLI deletes this file otherwise.
//
// Flow (all through Better Auth's own endpoints under /api/auth/*,
// called from frontend/src/components/SignIn.tsx via authClient):
//   1. POST /email-otp/send-verification-otp { email, type: "sign-in" }
//      → stores the code (keyed hash, below) and calls
//        sendVerificationOTP() → sendEmail().
//   2. POST /sign-in/email-otp { email, otp }
//      → verifies, creates the user on first sign-in (emailVerified =
//        true), and sets the same HTTP-only session cookie Google
//        sign-in does. No token ever reaches frontend JS.
//
// No schema changes beyond auth_throttle. Codes are stored in the
// Postgres `verification` table (auth.ts configures no
// secondaryStorage), and the sign-in route consumes them with an atomic
// delete, so a code can only be redeemed once even under concurrent
// requests.
type OtpEnv = EmailEnv & { BETTER_AUTH_SECRET: string };

// HMAC-SHA256 keyed with BETTER_AUTH_SECRET. Better Auth's built-in
// "hashed" mode is an unsalted SHA-256 — with a 6-digit code space, anyone
// who can read the `verification` table inside the 5-minute window could
// brute-force it offline in microseconds. Keying the hash with a server
// secret that isn't in the database makes a DB-only leak useless.
async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`email-otp:${message}`));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function emailOtpPlugin(env: OtpEnv) {
  return emailOTP({
    otpLength: 6,
    // 5 minutes. Short on purpose — a code is a bearer credential
    // sitting in an inbox.
    expiresIn: 300,
    // Wrong guesses per code before it's invalidated and the user has
    // to request a new one. With 6 digits and 3 attempts, a guesser's
    // odds per code are 3 in a million.
    allowedAttempts: 3,
    storeOTP: { hash: (otp) => hmacHex(env.BETTER_AUTH_SECRET, otp) },
    // The plugin's own per-endpoint limit (on top of the global
    // rateLimit in auth.ts), per IP (cf-connecting-ip — see
    // advanced.ipAddress in auth.ts). These keys are counted atomically
    // in Postgres (see rate-limit-storage.ts). Applies separately to EACH
    // email-otp endpoint: 3 code sends per minute AND 3 sign-in attempts
    // per minute, per IP. The per-EMAIL limits live in
    // emailOtpThrottlePlugin() below.
    rateLimit: { window: 60, max: 3 },
    async sendVerificationOTP({ email, otp, type }) {
      // Only "sign-in" is wired into the UI. The plugin also exposes
      // email-verification / password-reset / change-email flows that
      // reuse this same callback; they'd get a correctly-worded but
      // generic code email here until something in the app uses them.
      const purpose = type === "sign-in" ? "sign-in" : "verification";
      // The code goes in the BODY only. Subjects are logged and shown in
      // notification previews / provider dashboards; never put a live
      // credential there.
      const sent = await sendEmail(env, {
        to: email,
        subject: `Your ${purpose} code`,
        html: `<p>Your ${purpose} code is:</p><p style="font-size:24px;font-weight:bold;letter-spacing:4px">${otp}</p><p>It expires in 5 minutes. If you didn't request it, you can ignore this email.</p>`,
        text: `Your ${purpose} code is ${otp}\n\nIt expires in 5 minutes. If you didn't request it, you can ignore this email.`,
      });
      // sendEmail() never throws and returns false when nothing was
      // sent. Locally that's the intended "code is in the console" path;
      // in a deployed environment it means no working email provider, and
      // silently swallowing it would leave users waiting on a code that
      // will never arrive. Fail the request instead.
      if (!sent && !isLocalDev(env)) {
        throw new APIError("INTERNAL_SERVER_ERROR", {
          message: "Email delivery is not configured",
        });
      }
    },
  });
}

// Per-EMAIL limits, atomic in Postgres. The per-IP limit above can't
// stop a distributed attacker from mail-bombing one address (and burning
// your sender reputation) or from spreading guesses at one account's code
// across many IPs. Counts are keyed on the normalised email address.
//   - code sends:    3 per 10 minutes
//   - sign-in tries: 10 per 10 minutes (a code allows 3 wrong guesses, so
//                    this is a few fresh codes' worth)
// Trade-off: someone who knows your email can burn its quota and briefly
// block you from signing in by code; Google sign-in is unaffected.
export function emailOtpThrottlePlugin(db: Db): BetterAuthPlugin {
  const LIMITS: Record<string, { name: string; window: number; max: number }> = {
    "/email-otp/send-verification-otp": { name: "send", window: 600, max: 3 },
    "/sign-in/email-otp": { name: "signin", window: 600, max: 10 },
  };
  return {
    id: "email-otp-throttle",
    hooks: {
      before: [
        {
          matcher: (ctx) => !!ctx.path && ctx.path in LIMITS,
          handler: createAuthMiddleware(async (ctx) => {
            const rule = LIMITS[ctx.path]!;
            const email = (ctx.body as { email?: unknown } | undefined)?.email;
            if (typeof email !== "string" || !email) return; // schema validation will reject it
            const { allowed, retryAfter } = await consumeThrottle(
              db,
              `otp-email|${rule.name}|${email.trim().toLowerCase()}`,
              rule
            );
            if (!allowed) {
              throw new APIError("TOO_MANY_REQUESTS", {
                message: `Too many attempts. Try again in ${retryAfter}s.`,
              });
            }
          }),
        },
      ],
    },
  };
}
