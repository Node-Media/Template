### Transactional email (Cloudflare Email) needs account-side setup
**Symptom:** email-code sign-in, invites (tenant module), payment
emails or anything else built on `sendEmail()` works in `wrangler dev`
(the email shows up in the console) but nothing is delivered after
deploying — `wrangler tail` shows `[email] Cloudflare Email send
failed (E_...)`.
**Cause:** `backend/src/email/client.ts` sends through the Worker's
`send_email` binding (`[[send_email]] name = "EMAIL"` in
`wrangler.toml`). Under `wrangler dev` that binding is simulated —
nothing is delivered, the message is logged locally — so local dev
never exercises the real requirements:
- The domain in `EMAIL_FROM` must use Cloudflare DNS and be onboarded
  in the dashboard (Compute > Email Service > Email Sending > Onboard
  Domain), which adds the SPF/DKIM/DMARC records. Otherwise:
  `E_SENDER_NOT_VERIFIED` / `E_SENDER_DOMAIN_NOT_AVAILABLE`.
- Sending to arbitrary recipients (i.e. any user signing in) needs
  the Workers Paid plan. On the free plan only destination addresses
  verified in your account's Email Routing are allowed:
  `E_RECIPIENT_NOT_ALLOWED`.
- Email Sending is in beta and new accounts start with a small daily
  quota: `E_DAILY_LIMIT_EXCEEDED` / `E_RATE_LIMIT_EXCEEDED`.
**Fix:** onboard the domain, set `EMAIL_FROM` in `wrangler.toml`'s
`[vars]` to an address on it (it ships as the placeholder
`noreply@example.com`, which will fail), and be on Workers Paid
before launch. No API key or secret is involved. To send real emails
from local dev, add `remote = true` to the `[[send_email]]` block
(then every local request really delivers).
**Encoding requirement:** every email in this project goes through
the one `sendEmail()` in `backend/src/email/client.ts` — never call
`env.EMAIL.send()` directly elsewhere, or switching providers later
silently misses it. `sendEmail()` never throws on a failed or skipped
send — it's fire-and-forget by design and logs the error `code`. Don't
wrap calls to it in try/catch expecting a thrown error; check the
boolean return value instead if a call site needs to know. The
binding's type is declared locally in `client.ts`, not taken from
`@cloudflare/workers-types` (older versions only know the Email
Routing form of `send()`).

