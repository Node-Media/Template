// Razorpay half of the provider-specific checkout boundary (the Whop
// module ships a different lib/checkout.ts with the same signature).
// Opens the embedded Razorpay Checkout for whatever /api/payments/checkout
// returned — a subscription (subscription_id) or a one-time order
// (order_id). The webhook (POST /api/payments/webhook) is the source of
// truth for entitlements; the /verify call here is only for immediate
// UI feedback.
import { apiClient } from "./api-client";

declare global {
  interface Window {
    Razorpay?: new (options: Record<string, unknown>) => { open: () => void };
  }
}

type CheckoutResponse =
  | { kind: "subscription"; subscriptionId: string; shortUrl: string; keyId?: string | null }
  | { kind: "order"; orderId: string; amount: number; currency: string; keyId?: string | null };

function isCheckoutResponse(v: unknown): v is CheckoutResponse {
  const k = (v as { kind?: unknown } | null)?.kind;
  return k === "subscription" || k === "order";
}

const CHECKOUT_JS = "https://checkout.razorpay.com/v1/checkout.js";
let loading: Promise<void> | null = null;

function loadCheckoutScript(): Promise<void> {
  if (window.Razorpay) return Promise.resolve();
  if (!loading) {
    loading = new Promise<void>((resolve, reject) => {
      const s = document.createElement("script");
      s.src = CHECKOUT_JS;
      s.onload = () => resolve();
      s.onerror = () => {
        loading = null;
        reject(new Error("Failed to load Razorpay Checkout"));
      };
      document.head.appendChild(s);
    });
  }
  return loading;
}

// `res` is typed `unknown` so billing.tsx (shared, provider-blind) can
// pass the /checkout response straight through.
export async function startCheckout(res: unknown): Promise<void> {
  if (!isCheckoutResponse(res)) return;
  await loadCheckoutScript();
  if (!window.Razorpay) throw new Error("Razorpay Checkout unavailable");

  const options: Record<string, unknown> = {
    key: res.keyId ?? undefined,
    // Razorpay's success handler returns snake_case fields; POST them
    // straight to /verify through the typed RPC client.
    handler: async (r: Record<string, string>) => {
      try {
        await apiClient.api.payments.verify.$post({
          json: {
            razorpay_payment_id: r.razorpay_payment_id ?? "",
            razorpay_signature: r.razorpay_signature ?? "",
            razorpay_order_id: r.razorpay_order_id,
            razorpay_subscription_id: r.razorpay_subscription_id,
          },
        });
      } finally {
        window.location.reload();
      }
    },
  };

  if (res.kind === "subscription") {
    options.subscription_id = res.subscriptionId;
  } else {
    options.order_id = res.orderId;
    options.amount = res.amount;
    options.currency = res.currency;
  }

  new window.Razorpay(options).open();
}
