import { eq } from "drizzle-orm";
import type { Db } from "../db/client";
import { user } from "../db/schema";
import { getPlan } from "./plans";
import { sendEmail, escapeHtml, type EmailEnv } from "../email/client";

// Transactional email for payment events. Sends through
// backend/src/email/client.ts, which every project ships in some
// version (log-only, Resend or Cloudflare Email — picked at scaffold
// time), so this compiles and runs whatever email provider was chosen,
// including none. Fire-and-forget: never throws (the webhook has
// already committed its state change before this runs), so an email
// outage can't trigger a payment provider retry.
export type PaymentEmailEnv = EmailEnv & {
  FRONTEND_URL?: string;
};

export type PaymentEmailKind =
  | "subscription_started"
  | "subscription_renewed"
  | "subscription_canceled"
  | "payment_failed"
  | "purchase_completed";

type Args = {
  kind: PaymentEmailKind;
  userId: string;
  planKey?: string | null;
  amount?: number | null;
  currency?: string | null;
};

export async function sendPaymentEmail(db: Db, env: PaymentEmailEnv, args: Args): Promise<void> {
  try {
    const [u] = await db
      .select({ email: user.email, name: user.name })
      .from(user)
      .where(eq(user.id, args.userId))
      .limit(1);
    if (!u?.email) return;

    const { subject, html } = render(args, u.name, env.FRONTEND_URL);

    // Never throws and logs instead of sending when no provider is
    // configured — see backend/src/email/client.ts.
    await sendEmail(env, { to: u.email, subject, html });
  } catch (err) {
    console.error(`[payments-email] failed: ${String(err)}`);
  }
}

function render(args: Args, name: string, frontendUrl?: string): { subject: string; html: string } {
  const planLabel = args.planKey ? getPlan(args.planKey)?.label ?? args.planKey : "your plan";
  const label = escapeHtml(String(planLabel));
  const billingLink = frontendUrl
    ? `<p><a href="${escapeHtml(frontendUrl.replace(/\/$/, ""))}/billing">Manage your billing</a></p>`
    : "";
  const hi = `<p>Hi ${escapeHtml(name || "there")},</p>`;

  switch (args.kind) {
    case "subscription_started":
      return {
        subject: `You're subscribed to ${planLabel}`,
        html: `${hi}<p>Your ${label} subscription is now active.</p>${billingLink}`,
      };
    case "subscription_renewed":
      return {
        subject: `${planLabel} renewed`,
        html: `${hi}<p>Your ${label} subscription renewed successfully.</p>${billingLink}`,
      };
    case "subscription_canceled":
      return {
        subject: `${planLabel} canceled`,
        html: `${hi}<p>Your ${label} subscription has been canceled.</p>${billingLink}`,
      };
    case "payment_failed":
      return {
        subject: `Payment failed for ${planLabel}`,
        html: `${hi}<p>We couldn't process your latest payment for ${label}. We'll retry automatically — please check your payment method.</p>${billingLink}`,
      };
    case "purchase_completed": {
      const amt =
        typeof args.amount === "number"
          ? ` (${(args.amount / 100).toFixed(2)} ${escapeHtml(args.currency || "")})`
          : "";
      return {
        subject: `Your purchase of ${planLabel} is confirmed`,
        html: `${hi}<p>Thanks! Your purchase of ${label}${amt} is confirmed.</p>${billingLink}`,
      };
    }
  }
}
