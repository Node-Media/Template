import { createFileRoute } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { apiClient } from "../lib/api-client";
import { signOut, useSession } from "../lib/auth-client";
import { SignIn } from "../components/SignIn";

export const Route = createFileRoute("/")({
  component: Index,
});

function Index() {
  const { data: session, isPending } = useSession();

  const { data: health } = useQuery({
    queryKey: ["health"],
    queryFn: async () => {
      const res = await apiClient.api.health.$get();
      return res.json();
    },
  });

  if (isPending) return <p>Loading...</p>;

  return (
    <div>
      <h1>{"{{PROJECT_NAME}}"}</h1>
      <p>Backend health: {health?.ok ? "ok" : "unknown"}</p>
      {session?.user ? (
        <div>
          <p>Signed in as {session.user.email}</p>
          <button onClick={() => signOut()}>Sign out</button>
        </div>
      ) : (
        <SignIn />
      )}
    </div>
  );
}
