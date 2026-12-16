### Email-code sign-in (no password)
**How it works:** Better Auth's `emailOTP` plugin, configured once in
`backend/src/auth/email-otp.ts` and added to `plugins` in
`backend/src/auth/auth.ts`. The frontend (`frontend/src/components/SignIn.tsx`)
calls `authClient.emailOtp.sendVerificationOtp({ email, type: "sign-in" })`,
then `authClient.signIn.emailOtp({ email, otp })`. The second call sets
the same HTTP-only session cookie as any other sign-in method; the
user row is created on first sign-in with `emailVerified = true`. No
schema changes. Codes live in the Postgres `verification` table
(hashed, with an expiry), not in KV.
**Settings, and why:** 6 digits, 5-minute expiry, 3 wrong attempts
per code, stored as an HMAC keyed with `BETTER_AUTH_SECRET` (Better Auth's
built-in `"hashed"` mode is an unsalted SHA-256, which a 6-digit code
space makes trivially reversible for anyone who can read the
`verification` table), and per IP: max 3 code sends AND max 3 sign-in
attempts per minute, each counted separately, on top of the global auth
limit. Those per-IP counts are atomic (Postgres `auth_throttle` table,
see `rate-limit-storage.ts`'s `STRICT_PATH`). Per EMAIL (so a botnet
can't mail-bomb one address): 3 sends and 10 sign-in attempts per 10
minutes, via `emailOtpThrottlePlugin()` in `email-otp.ts`. The IP comes from `cf-connecting-ip`
(`advanced.ipAddress` in `auth.ts`); without that, Workers has no
client IP and every user would share ONE bucket — 3 sends per minute
for the whole app. Locally, every request comes from your own machine,
so testing several sign-ins within a minute hits the limit — wait a
minute (or restart `wrangler dev` with `.wrangler/state` cleared).
**The code is never in the subject.** Subjects are logged and shown in
notification previews; the code is in the body only.
**Local dev:** the code is in the backend console. `sendEmail()` prints
the message body (code included) ONLY when `FRONTEND_URL` is localhost —
with Resend and no `RESEND_API_KEY` instead of sending, and with Cloudflare
Email as well as the simulated binding. In any deployed environment with
no working provider it logs just "message NOT sent" and the send request
fails with an error, rather than silently leaving users waiting for a
code: configure the provider before going live.
**Disabled endpoint:** `POST /api/auth/email-otp/check-verification-otp`
is turned off via `disabledPaths` in `auth.ts`. It validates a code
without consuming it and its attempt counter is not atomic, so parallel
calls could test many guesses against one code. Sign-in goes through
`/sign-in/email-otp`, which consumes the code atomically.
**Don't:** add a password field, store the code anywhere on the
frontend, or roll a custom OTP route — extend the plugin options
instead. Don't loosen `allowedAttempts`/`rateLimit` without a reason;
they are what makes a 6-digit code safe.
<!-- @auth:google+email-otp:start -->
**Account linking:** an email-code user and a Google sign-in with the
same verified address resolve to the same user (Better Auth links
accounts when the provider reports the email as verified).
<!-- @auth:google+email-otp:end -->

