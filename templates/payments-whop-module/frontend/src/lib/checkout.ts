// Whop hands back a hosted checkout URL — send the browser there. After
// payment Whop redirects back (the optional redirect_url), and the
// webhook (POST /api/payments/webhook) is what actually provisions
// access. This is the Whop half of the provider-specific checkout
// boundary; the Razorpay module ships a different lib/checkout.ts with
// the same `startCheckout` signature, and billing.tsx imports whichever
// one is present.
// `res` is whatever POST /api/payments/checkout returned — typed
// `unknown` so billing.tsx (shared, provider-blind) can hand it over
// without narrowing a union that includes error shapes.
export function startCheckout(res: unknown): void {
  const url = (res as { purchaseUrl?: unknown })?.purchaseUrl;
  if (typeof url === "string") {
    window.location.href = url;
  }
}
