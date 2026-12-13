### Email-code sign-in (no password)
**How it works:** Better Auth's `emailOTP` plugin, configured once in
`backend/src/auth/email-otp.ts` and added to `plugins` in
`backend/src/auth/auth.ts`. The frontend (`frontend/src/components/SignIn.tsx`)
calls `authClient.emailOtp.sendVerificationOtp({ email, type: "sign-in" })`,
then `authClient.signIn.emailOtp({ email, otp })`. The second call sets
the same HTTP-only session cookie as any other sign-in method; the
user row is created on first sign-in with `emailVerified = true`. No
schema changes. Codes live in KV (`RATE_LIMIT_KV`, via
`secondaryStorage`) with a TTL, not in the Postgres `verification`
table — that table staying empty is expected, same as `session`.
**Settings, and why:** 6 digits, 5-minute expiry, 3 wrong attempts
per code, stored hashed (a DB leak doesn't expose live codes), and
per IP: max 3 code sends AND max 3 sign-in attempts per minute, each
counted separately, on top of the global auth limit (stops
mail-bombing an address through your sender reputation; backed by the
same KV `secondaryStorage` — KV's 60s minimum TTL means the window
can't go lower). The IP comes from `cf-connecting-ip`
(`advanced.ipAddress` in `auth.ts`); without that, Workers has no
client IP and every user would share ONE bucket — 3 sends per minute
for the whole app. Locally, every request comes from your own machine,
so testing several sign-ins within a minute hits the limit — wait a
minute (or restart `wrangler dev` with `.wrangler/state` cleared).
**Local dev:** the code is in the backend console. With Resend and no
`RESEND_API_KEY`, `sendEmail()` logs the whole email instead of
sending. With Cloudflare Email, `wrangler dev` simulates the binding
and logs `send_email binding called` with the code in the Subject line
(the bodies are written under `backend/.wrangler/tmp/email/`). That same fallback
means a production deploy with an unconfigured provider prints live
sign-in codes into `wrangler tail`: configure the provider before
going live.
**Don't:** add a password field, store the code anywhere on the
frontend, or roll a custom OTP route — extend the plugin options
instead. Don't loosen `allowedAttempts`/`rateLimit` without a reason;
they are what makes a 6-digit code safe.
<!-- @auth:google+email-otp:start -->
**Account linking:** an email-code user and a Google sign-in with the
same verified address resolve to the same user (Better Auth links
accounts when the provider reports the email as verified).
<!-- @auth:google+email-otp:end -->

