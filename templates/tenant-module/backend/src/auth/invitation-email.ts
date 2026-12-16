import { sendEmail, escapeHtml, type EmailEnv } from "../email/client";

// Sends through backend/src/email/client.ts, whichever version of it
// this project shipped with (log-only, Resend or Cloudflare Email —
// picked at scaffold time). With no provider, or one that isn't
// configured yet, sendEmail() logs the email (including the accept
// link below) to the backend console instead, so invites stay usable
// in local dev either way.
type InvitationEmailEnv = EmailEnv & {
  FRONTEND_URL: string;
};

type InvitationEmailData = {
  id: string;
  email: string;
  role: string | string[];
  organization: { name: string };
};

export async function sendInvitationEmail(
  env: InvitationEmailEnv,
  data: InvitationEmailData
): Promise<void> {
  const acceptUrl = `${env.FRONTEND_URL}/accept-invite/${data.id}`;
  // organization.name is a plain user-typed field (see createOrg() in
  // frontend/src/routes/index.tsx — no sanitization on the way in)
  // and role can technically be an array per the org plugin's own
  // type. Both go through escapeHtml() before landing in the HTML
  // body — raw template-literal interpolation doesn't auto-escape the
  // way JSX does, so skipping this would let one user's chosen org
  // name inject markup into another person's real inbox. The subject
  // line and text body are plain text, not HTML — escaping them too
  // would show a literal "&amp;" for an org named e.g. "Bed &
  // Breakfast", so they use the raw values instead.
  // Subjects are header values: strip CR/LF (and Unicode line separators)
  // so a crafted org name can't inject extra headers, and cap the length.
  const subjectOrgName = data.organization.name.replace(/[\r\n\u2028\u2029]+/g, " ").slice(0, 100);
  await sendEmail(env, {
    to: data.email,
    subject: `You've been invited to join ${subjectOrgName}`,
    html: `<p>You've been invited to join <strong>${escapeHtml(data.organization.name)}</strong> as ${escapeHtml(String(data.role))}.</p><p><a href="${acceptUrl}">Accept invitation</a></p>`,
    text: `You've been invited to join ${data.organization.name} as ${String(data.role)}.\n\nAccept: ${acceptUrl}`,
  });
}
