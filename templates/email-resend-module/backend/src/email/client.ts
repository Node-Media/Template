// Resend version of backend/src/email/client.ts — copied over base's
// log-only default when "Resend" was picked as the email provider at
// scaffold time. Same exports and same never-throws contract as the
// other two versions (base log-only, Cloudflare Email), so callers
// never change when the provider does.
//
// Plain fetch() against Resend's HTTP API — no `resend` npm package.
// Same reasoning as everywhere else in this template that talks to an
// external service from inside a Worker: a raw fetch() call is
// guaranteed Workers-compatible, where a Node-oriented SDK might carry
// dependencies that aren't. Resend's API is a single POST, so the SDK
// buys nothing here.
export type EmailEnv = {
  // Optional so every caller doesn't have to special-case "no key
  // configured yet" themselves — sendEmail() falls back to logging
  // instead of sending (see below) whenever this is missing.
  RESEND_API_KEY?: string;
  // Only used to detect a local dev server for the log-only fallback.
  FRONTEND_URL?: string;
  // "Name <address@domain>" or a bare address. Resend requires the
  // domain to be verified before it will send from it — until then,
  // use the sandbox address `onboarding@resend.dev`, which only
  // delivers to the email address on your own Resend account (fine
  // for local dev, not for real users).
  EMAIL_FROM?: string;
};

export type SendEmailArgs = {
  to: string;
  subject: string;
  html: string;
  text?: string;
};

// Fire-and-forget by design: a failed email send logs loudly but never
// throws. Invitation and payment call sites have already committed
// their real side effect (the invitation row, the subscription state)
// before sending — the email is a notification about something that
// already succeeded. Email-code sign-in is the exception where the
// email IS the point; Better Auth has already stored the code by then,
// so a failed send just means the user asks for a new code. If a
// future call site needs to know delivery failed, check the return
// value (`false` = not sent) rather than wrapping this in try/catch
// expecting a throw.
//
// That guarantee covers network-level failure too (DNS, connection
// refused, a Resend outage), not just a non-2xx response — the fetch()
// call itself is inside the try/catch below, so a Resend outage can't
// turn into an uncaught rejection failing whatever real request
// triggered the email.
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
  if (!env.RESEND_API_KEY || !env.EMAIL_FROM) {
    if (isLocalDev(env)) {
      console.log(
        `[email] RESEND_API_KEY/EMAIL_FROM not configured — logging instead of sending.\nto: ${to}\nsubject: ${subject}\n${text ?? html}`
      );
    } else {
      console.error(`[email] RESEND_API_KEY/EMAIL_FROM not configured — "${subject}" was NOT sent (body not logged outside local dev).`);
    }
    return false;
  }

  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      signal: AbortSignal.timeout(10_000),
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ from: env.EMAIL_FROM, to, subject, html, ...(text ? { text } : {}) }),
    });

    if (!res.ok) {
      // Status only: the response body can echo recipient addresses and message content.
      console.error(`[email] Resend API error ${res.status}`);
      return false;
    }
    return true;
  } catch (err) {
    console.error(`[email] Failed to reach Resend: ${String(err)}`);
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
