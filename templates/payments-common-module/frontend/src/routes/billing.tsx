import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiClient } from "../lib/api-client";
import { useSession } from "../lib/auth-client";
import { startCheckout } from "../lib/checkout";

// Provider-agnostic billing page. The per-provider bit — turning the
// /checkout response into an actual payment flow — is isolated in
// ../lib/checkout.ts (Whop: redirect; Razorpay: embedded Checkout). The
// webhook is the source of truth for entitlements; this page just kicks
// off checkout and reflects what the backend already knows.
export const Route = createFileRoute("/billing")({
  component: Billing,
});

function Billing() {
  const { data: session, isPending } = useSession();
  const queryClient = useQueryClient();

  const plansQuery = useQuery({
    queryKey: ["payments", "plans"],
    queryFn: async () => (await apiClient.api.payments.plans.$get()).json(),
  });

  const subQuery = useQuery({
    queryKey: ["payments", "subscription"],
    enabled: !!session?.user,
    queryFn: async () => {
      const res = await apiClient.api.payments.subscription.$get();
      if (!res.ok) return null;
      return res.json();
    },
  });

  const checkout = useMutation({
    mutationFn: async (planKey: string) => {
      const res = await apiClient.api.payments.checkout.$post({ json: { planKey } });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error ?? "Checkout failed");
      }
      return res.json();
    },
    onSuccess: (data) => startCheckout(data),
  });

  const cancel = useMutation({
    mutationFn: async () => {
      const res = await apiClient.api.payments.subscription.cancel.$post({ json: {} });
      if (!res.ok) throw new Error("Could not cancel subscription");
      return res.json();
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["payments"] }),
  });

  if (isPending) return <p>Loading…</p>;
  if (!session?.user) return <p>Please sign in to manage billing.</p>;

  const sub = subQuery.data?.subscription ?? null;

  return (
    <div>
      <h1>Billing</h1>

      <section>
        <h2>Current plan</h2>
        {sub ? (
          <>
            <p>
              {sub.planKey} — <strong>{sub.status}</strong>
            </p>
            {sub.currentPeriodEnd ? (
              <p>Renews / ends: {new Date(sub.currentPeriodEnd).toLocaleDateString()}</p>
            ) : null}
            {sub.cancelAtPeriodEnd ? <p>Scheduled to cancel at the end of the period.</p> : null}
            <button disabled={cancel.isPending} onClick={() => cancel.mutate()}>
              {cancel.isPending ? "Cancelling…" : "Cancel subscription"}
            </button>
          </>
        ) : (
          <p>No active subscription.</p>
        )}
      </section>

      <section>
        <h2>Plans</h2>
        {checkout.isError ? (
          <p style={{ color: "crimson" }}>{(checkout.error as Error).message}</p>
        ) : null}
        <ul>
          {plansQuery.data?.plans.map((plan) => {
            const isCurrent = sub?.planKey === plan.key;
            return (
              <li key={plan.key}>
                <strong>{plan.label}</strong> — {(plan.price.amount / 100).toLocaleString()}{" "}
                {plan.price.currency}
                {plan.kind === "subscription" && plan.price.interval
                  ? ` / ${plan.price.interval}`
                  : " (one-time)"}{" "}
                <button
                  disabled={checkout.isPending || isCurrent}
                  onClick={() => checkout.mutate(plan.key)}
                >
                  {isCurrent ? "Current" : plan.kind === "subscription" ? "Subscribe" : "Buy"}
                </button>
              </li>
            );
          })}
        </ul>
      </section>
    </div>
  );
}
