// EDIT THIS FILE. It is the single source of truth for what you sell and
// what each plan unlocks. The checkout route, the webhook handlers, and
// every entitlement check read from here — nothing else needs changing
// to add or rename a plan.
//
// Each entry:
//   key           the object key — your internal id. Stored verbatim on
//                 subscription/purchase rows and used by
//                 requireEntitlement()/getEntitlements(). Rename freely,
//                 but a rename orphans existing rows carrying the old key.
//   kind          "subscription" (recurring) or "one_time" (pay once).
//   entitlements  capability strings this plan grants. Opaque to the
//                 payments layer — they mean whatever your app checks.
//   price         DISPLAY values for the billing page. For a Razorpay
//                 one-time plan `price.amount` (minor units — paise for
//                 INR) is also the amount actually charged; for every
//                 subscription the real amount lives in the provider
//                 dashboard and this is cosmetic.
//   whop/razorpay the provider's own id for this plan. Fill in the block
//                 for the provider THIS project was scaffolded with; the
//                 other is ignored. Checkout returns 400 for a plan
//                 whose id for the active provider is still "".

export type PlanKind = "subscription" | "one_time";

export type PlanDef = {
  label: string;
  kind: PlanKind;
  entitlements: string[];
  price: { amount: number; currency: string; interval?: "monthly" | "yearly" };
  // Whop: a plan id (plan_xxx) from Product > Pricing — a "renewal" plan
  // for kind:"subscription", a "one_time" plan for kind:"one_time".
  whop?: { planId: string };
  // Razorpay: for kind:"subscription", a Plan id (plan_xxx) from
  // Subscriptions > Plans. Omit for kind:"one_time" — the Orders API
  // takes the amount from `price.amount` directly.
  razorpay?: { planId: string };
};

export const PLANS = {
  pro_monthly: {
    label: "Pro",
    kind: "subscription",
    entitlements: ["pro"],
    price: { amount: 69900, currency: "INR", interval: "monthly" },
    whop: { planId: "" },
    razorpay: { planId: "" },
  },
  lifetime: {
    label: "Lifetime",
    kind: "one_time",
    entitlements: ["pro", "lifetime"],
    price: { amount: 4999900, currency: "INR" },
    whop: { planId: "" },
  },
} satisfies Record<string, PlanDef>;

export type PlanKey = keyof typeof PLANS;

const REGISTRY: Record<string, PlanDef> = PLANS;

export function getPlan(key: string): PlanDef | undefined {
  // Own-property check: "__proto__" / "constructor" / "toString" must not
  // resolve to inherited Object.prototype members.
  return Object.hasOwn(REGISTRY, key) ? REGISTRY[key] : undefined;
}

// Reverse lookup: given a provider's own plan id as it appears in a
// webhook payload, find our internal key. The webhook handlers use this
// only as a fallback — the checkout metadata (notes.planKey /
// metadata.planKey) is the primary channel and usually round-trips.
export function planKeyForProviderPlanId(
  provider: "whop" | "razorpay",
  providerPlanId: string
): PlanKey | undefined {
  if (!providerPlanId) return undefined;
  for (const key of Object.keys(REGISTRY) as PlanKey[]) {
    const def = REGISTRY[key];
    if (provider === "whop" && def.whop?.planId === providerPlanId) return key;
    if (provider === "razorpay" && def.razorpay?.planId === providerPlanId) return key;
  }
  return undefined;
}

// The subset safe to hand to the browser (GET /api/payments/plans) —
// provider ids stripped.
export function publicPlans() {
  return (Object.keys(REGISTRY) as PlanKey[]).map((key) => {
    const def = REGISTRY[key];
    return {
      key,
      label: def.label,
      kind: def.kind,
      entitlements: def.entitlements,
      price: def.price,
    };
  });
}
