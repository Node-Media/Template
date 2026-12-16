// Default: no email provider configured. This file always exists so
// every feature that sends mail (email-code sign-in, invitations,
// payment receipts) imports one `sendEmail()` from one place, whatever
// provider — if any — the project was scaffolded with. Picking
// "Resend" or "Cloudflare Email" at scaffold time replaces this file
// with a real implementation (templates/email-resend-module/ or
// templates/email-cloudflare-module/ in the CLI's own repo). Same
// function signature and same never-throws contract in all three
// versions, so callers never change when the provider does.
export type EmailEnv = {
  // Unused by this log-only version — declared so callers can type
  // their env against EmailEnv without caring which version shipped.
  EMAIL_FROM?: string;
  // Only used to detect a local dev server for the log-only fallback.
  FRONTEND_URL?: string;
};

export type SendEmailArgs = {
  to: string;
  subject: string;
  html: string;
  // Plain-text alternative. Optional — providers that need one derive
  // nothing from `html` on their own, so pass it when you have it.
  text?: string;
};

// Logs instead of sending. Returns false (= not sent), same as the
// real versions do when unconfigured or when delivery fails.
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
  if (isLocalDev(env)) {
    console.log(`[email] no email provider configured — logging instead of sending.\nto: ${to}\nsubject: ${subject}\n${text ?? html}`);
  } else {
    console.error(`[email] no email provider configured — message "${subject}" was NOT sent (body not logged outside local dev).`);
  }
  return false;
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
