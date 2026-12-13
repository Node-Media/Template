### Transactional email (Resend) logs instead of sending until configured
**Symptom:** email-code sign-in, invite-by-email (tenant module),
payment emails or any other feature built on `sendEmail()` doesn't
seem to deliver anything — no error, just nothing in the recipient's
inbox.
**Cause:** `backend/src/email/client.ts`'s `sendEmail()` requires both
`RESEND_API_KEY` and `EMAIL_FROM` to actually call Resend's API; with
either unset, it logs the email's contents to the console instead of
sending — by design, not a bug, so local dev works before a real
Resend account exists. `EMAIL_FROM` ships with a real default
(`onboarding@resend.dev` in `wrangler.toml`'s `[vars]`), so in practice
it's `RESEND_API_KEY` being unset (the default in a freshly generated
project — it's not a `[vars]` default since it's a real secret) that
triggers the log-instead-of-send fallback.
**Fix:** set `RESEND_API_KEY` (from
[resend.com/api-keys](https://resend.com/api-keys)) via
`.dev.vars`/`wrangler secret put` — same as `DATABASE_URL` or
`BETTER_AUTH_SECRET`. `EMAIL_FROM` lives in `wrangler.toml`'s `[vars]`
instead, since it isn't secret (it's just the From: address on
outgoing mail, same sensitivity as `FRONTEND_URL`/`BACKEND_URL`) — but
it needs a domain verified in Resend before it can send to real
recipients; until then, the shipped default
`EMAIL_FROM=onboarding@resend.dev` only delivers to the email address
on your own Resend account, not to arbitrary users.
**Encoding requirement:** every email in this project goes through
the one `sendEmail()` in `backend/src/email/client.ts` — never add a
second, direct `fetch()` to Resend elsewhere, or switching providers
later silently misses it. `sendEmail()` never throws on a failed or
skipped send (see the comment on it) — it's fire-and-forget by
design. Don't wrap calls to it in try/catch expecting a thrown error;
check the boolean return value instead if a call site needs to know.

