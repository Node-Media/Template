import { eq } from "drizzle-orm";
import type { Db } from "../db/client";
import { user } from "../db/schema";
import { getPlan } from "./plans";
import { sendEmail, escapeHtml, type EmailEnv } from "../email/client";
import {
  createNotification,
  type CreateNotificationArgs,
  type NotificationEnv,
} from "../notifications/store";

// Overrides payments-common's payments/emails.ts. Same sendPaymentEmail()
// contract (the webhook handlers call it unchanged), but every payment
// event ALSO writes an in-app notification row + fires browser push.
// Only copied when both the payments and notification modules were added
// at scaffold time — otherwise "../notifications/store" wouldn't exist.
export type PaymentEmailEnv = EmailEnv & {
  FRONTEND_URL?: string;
} & NotificationEnv;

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
  // In-app notification first — it's the durable record and must land
  // even if the user has no email address on file.
  try {
    await createNotification(db, env, notificationFor(args));
  } catch (err) {
    console.error(`[payments-email] notification write failed: ${String(err)}`);
  }
  await emailUser(db, env, args);
}

function notificationFor(args: Args): CreateNotificationArgs {
  const plan = args.planKey ? getPlan(args.planKey)?.label ?? args.planKey : "your plan";
  switch (args.kind) {
    case "subscription_started":
      return {
        userId: args.userId,
        type: "subscription.started",
        title: `Subscribed to ${plan}`,
        body: `Your ${plan} subscription is now active.`,
      };
    case "subscription_renewed":
      return {
        userId: args.userId,
        type: "subscription.renewed",
        title: `${plan} renewed`,
        body: `Your ${plan} subscription renewed successfully.`,
      };
    case "subscription_canceled":
      return {
        userId: args.userId,
        type: "subscription.canceled",
        title: `${plan} canceled`,
        body: `Your ${plan} subscription has been canceled.`,
      };
    case "payment_failed":
      return {
        userId: args.userId,
        type: "payment.failed",
        title: "Payment failed",
        body: `We couldn't process your latest payment for ${plan}.`,
      };
    case "purchase_completed": {
      const amt =
        typeof args.amount === "number"
          ? ` (${(args.amount / 100).toFixed(2)} ${args.currency || ""})`
          : "";
      return {
        userId: args.userId,
        type: "purchase.completed",
        title: "Purchase confirmed",
        body: `Your purchase of ${plan}${amt} is confirmed.`,
      };
    }
  }
}

// --- same as payments-common/emails.ts below (its sendPaymentEmail
// body is emailUser here) — keep the two in sync ---

async function emailUser(db: Db, env: PaymentEmailEnv, args: Args): Promise<void> {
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
