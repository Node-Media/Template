import { emailOTP } from "better-auth/plugins";
import { sendEmail, type EmailEnv } from "../email/client";

// Email-code sign-in ("type your email, get a 6-digit code, no
// password"). Shared by base's and the tenant module's auth.ts so the
// two can't drift. Only present in projects scaffolded with the
// "Email code" sign-in method — the CLI deletes this file otherwise.
//
// Flow (all through Better Auth's own endpoints under /api/auth/*,
// called from frontend/src/components/SignIn.tsx via authClient):
//   1. POST /email-otp/send-verification-otp { email, type: "sign-in" }
//      → stores the code (hashed, below) and calls
//        sendVerificationOTP() → sendEmail().
//   2. POST /sign-in/email-otp { email, otp }
//      → verifies, creates the user on first sign-in (emailVerified =
//        true), and sets the same HTTP-only session cookie Google
//        sign-in does. No token ever reaches frontend JS.
//
// No schema changes. Because auth.ts configures secondaryStorage (KV),
// Better Auth keeps verification values — these codes included — in
// RATE_LIMIT_KV with a TTL matching expiresIn, NOT in the Postgres
// `verification` table (same as sessions; see the secondaryStorage
// comment in auth.ts). An empty `verification` table is expected.
export function emailOtpPlugin(env: EmailEnv) {
  return emailOTP({
    otpLength: 6,
    // 5 minutes. Short on purpose — a code is a bearer credential
    // sitting in an inbox.
    expiresIn: 300,
    // Wrong guesses per code before it's invalidated and the user has
    // to request a new one. With 6 digits and 3 attempts, a guesser's
    // odds per code are 3 in a million.
    allowedAttempts: 3,
    // Only a hash is stored, so a database leak doesn't hand out
    // live sign-in codes.
    storeOTP: "hashed",
    // The plugin's own per-endpoint limit (on top of the global
    // rateLimit in auth.ts), per IP (cf-connecting-ip — see
    // advanced.ipAddress in auth.ts), backed by the same KV
    // secondaryStorage. Applies separately to EACH email-otp endpoint:
    // 3 code sends per minute (stops mail-bombing an address through
    // your sender reputation) AND 3 sign-in attempts per minute (on top
    // of allowedAttempts above). KV's minimum TTL is 60s, so the window
    // can't go lower.
    rateLimit: { window: 60, max: 3 },
    async sendVerificationOTP({ email, otp, type }) {
      // Only "sign-in" is wired into the UI. The plugin also exposes
      // email-verification / password-reset / change-email flows that
      // reuse this same callback; they'd get a correctly-worded but
      // generic code email here until something in the app uses them.
      const purpose = type === "sign-in" ? "sign-in" : "verification";
      // sendEmail() never throws. With no provider configured (Resend
      // without RESEND_API_KEY, say) it logs the email — code included
      // — to the backend console instead; with Cloudflare Email,
      // `wrangler dev`'s simulated binding logs it (code in the
      // Subject line). Either way that's how you sign in locally
      // before email is set up. That also means an
      // unconfigured PRODUCTION deploy would print live codes into
      // `wrangler tail`; configure the provider before going live.
      await sendEmail(env, {
        to: email,
        subject: `Your ${purpose} code: ${otp}`,
        html: `<p>Your ${purpose} code is:</p><p style="font-size:24px;font-weight:bold;letter-spacing:4px">${otp}</p><p>It expires in 5 minutes. If you didn't request it, you can ignore this email.</p>`,
        text: `Your ${purpose} code is ${otp}\n\nIt expires in 5 minutes. If you didn't request it, you can ignore this email.`,
      });
    },
  });
}
