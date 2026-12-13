import { useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { authClient, useSession } from "../lib/auth-client";
import { SignIn } from "../components/SignIn";

// Where the invite's accept link points, however it reached the
// invitee — delivered by real email if this project has an email
// provider configured (see backend/src/auth/invitation-email.ts), or
// copied out of the backend's console by whoever invited them if not.
export const Route = createFileRoute("/accept-invite/$invitationId")({
  component: AcceptInvite,
});

function AcceptInvite() {
  const { invitationId } = Route.useParams();
  const { data: session, isPending: sessionPending } = useSession();
  const [result, setResult] = useState<"accepted" | "rejected" | null>(null);

  // get-invitation requires being signed in already (it checks the
  // invitation's email against the caller's session), so this only
  // fires once session is loaded and present.
  const { data: invitation, isPending: invitationPending } = useQuery({
    queryKey: ["invitation", invitationId],
    enabled: !!session?.user,
    queryFn: async () => {
      const res = await authClient.organization.getInvitation({
        query: { id: invitationId },
      });
      return res.data;
    },
  });

  if (sessionPending) return <p>Loading...</p>;

  if (!session?.user) {
    return (
      <div>
        <p>Sign in to view this invitation.</p>
        {/* Back to this same invite page after Google sign-in. */}
        <SignIn callbackURL={window.location.href} />
      </div>
    );
  }

  if (result === "accepted") {
    return (
      <div>
        <p>Invitation accepted — you're in.</p>
        <a href="/">Go to the app</a>
      </div>
    );
  }
  if (result === "rejected") {
    return <p>Invitation declined.</p>;
  }

  if (invitationPending) return <p>Loading invitation...</p>;
  if (!invitation) {
    return (
      <p>
        This invitation doesn't exist, has expired, or wasn't sent to{" "}
        {session.user.email}.
      </p>
    );
  }

  async function accept() {
    const { error } = await authClient.organization.acceptInvitation({ invitationId });
    if (!error) setResult("accepted");
  }

  async function reject() {
    const { error } = await authClient.organization.rejectInvitation({ invitationId });
    if (!error) setResult("rejected");
  }

  return (
    <div>
      <p>
        You've been invited to join <strong>{invitation.organizationName}</strong> as{" "}
        {invitation.role}.
      </p>
      <button onClick={accept}>Accept</button>
      <button onClick={reject}>Decline</button>
    </div>
  );
}
