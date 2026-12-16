// Cloudflare Email version of backend/src/email/client.ts — copied
// over base's log-only default when "Cloudflare Email" was picked as
// the email provider at scaffold time. Same exports and same
// never-throws contract as the other two versions (base log-only,
// Resend), so callers never change when the provider does.
//
// Sends through the Worker's `send_email` binding (`[[send_email]]
// name = "EMAIL"` in wrangler.toml) — no API key, no fetch(). See
// docs/AGENT_RULES.md for the account-side requirements (domain on
// Cloudflare DNS + onboarded to Email Service; Workers Paid plan to
// send to arbitrary recipients). Under `wrangler dev` the binding is
// simulated: nothing is delivered, the message is logged locally.

// The binding's shape, declared here rather than taken from
// @cloudflare/workers-types: older workers-types versions only know
// the Email Routing form of SendEmail (`send(EmailMessage)`), not the
// Email Service form below. Only the fields this file uses are listed
// — see https://developers.cloudflare.com/email-service/api/send-emails/workers-api/
// for cc/bcc/replyTo/attachments/headers.
type EmailAddress = { email: string; name?: string };
export type CloudflareEmailBinding = {
  send(message: {
    to: string | EmailAddress | (string | EmailAddress)[];
    from: string | EmailAddress;
    subject: string;
    html?: string;
    text?: string;
  }): Promise<{ messageId: string }>;
};

export type EmailEnv = {
  // Optional so a project whose wrangler.toml lost the binding degrades
  // to logging instead of crashing every caller.
  EMAIL?: CloudflareEmailBinding;
  // Bare address on a domain onboarded to Cloudflare Email Service —
  // sends from any other domain fail with E_SENDER_NOT_VERIFIED.
  EMAIL_FROM?: string;
  // Only used to detect a local dev server for the log-only fallback.
  FRONTEND_URL?: string;
};

export type SendEmailArgs = {
  to: string;
  subject: string;
  html: string;
  text?: string;
};

// Fire-and-forget by design: a failed email send logs loudly but never
// throws (see the same comment in the Resend version — the contract is
// identical across providers). Failures from the binding are thrown
// Errors carrying a `code` (E_SENDER_NOT_VERIFIED,
// E_RECIPIENT_NOT_ALLOWED, E_RATE_LIMIT_EXCEEDED, E_DAILY_LIMIT_EXCEEDED,
// ...), logged here so the real cause is visible in `wrangler tail`.
// The fallback log includes the message body — which carries sign-in
// codes and invitation links — so only emit it on a local dev server.
// In any deployed environment (FRONTEND_URL not localhost) log just the
// fact that mail wasn't sent, never the credential-bearing content.
export function isLocalDev(env: { FRONTEND_URL?: string }): boolean {
  try {
    const host = new URL(env.FRONTEND_URL ?? "").hostname;
    return host === "localhost" || host === "127.0.0.1" || host === "[::1]";
  } catch {
    return false;
  }
}

export async function sendEmail(env: EmailEnv, { to, subject, html, text }: SendEmailArgs): Promise<boolean> {
  if (!env.EMAIL || !env.EMAIL_FROM) {
    if (isLocalDev(env)) {
      console.log(
        `[email] EMAIL binding/EMAIL_FROM not configured — logging instead of sending.\nto: ${to}\nsubject: ${subject}\n${text ?? html}`
      );
    } else {
      console.error(`[email] EMAIL binding/EMAIL_FROM not configured — "${subject}" was NOT sent (body not logged outside local dev).`);
    }
    return false;
  }

  // Local dev: wrangler's simulated binding doesn't surface the message
  // body, and the subject deliberately no longer carries sign-in codes, so
  // print the message here. Never in a deployed environment.
  if (isLocalDev(env)) {
    console.log(`[email] (local dev) to: ${to}\nsubject: ${subject}\n${text ?? html}`);
  }

  try {
    await env.EMAIL.send({ to, from: env.EMAIL_FROM, subject, html, ...(text ? { text } : {}) });
    return true;
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    console.error(`[email] Cloudflare Email send failed${code ? ` (${code})` : ""}: ${String(err)}`);
    return false;
  }
}

// Escapes the five HTML-significant characters. Use this on any
// user-controlled string (an org name, a display name, anything
// someone typed into a form) before interpolating it into an email's
// `html` — unlike JSX, raw template-literal string interpolation into
// HTML does not auto-escape, so skipping this lets one user's chosen
// name break the markup or inject content into another person's real
// inbox.
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
