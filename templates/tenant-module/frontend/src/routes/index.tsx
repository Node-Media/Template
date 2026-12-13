import { useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { apiClient } from "../lib/api-client";
import {
  authClient,
  signOut,
  useSession,
  useListOrganizations,
  useActiveOrganization,
  useActiveMember,
} from "../lib/auth-client";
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
        <SignedIn userEmail={session.user.email} />
      ) : (
        <SignIn />
      )}
    </div>
  );
}

function SignedIn({ userEmail }: { userEmail: string }) {
  const queryClient = useQueryClient();
  const { data: organizations, refetch: refetchOrgs } = useListOrganizations();
  const [newOrgName, setNewOrgName] = useState("");
  const [switching, setSwitching] = useState<string | null>(null);

  const { data: current } = useQuery({
    queryKey: ["org", "current"],
    queryFn: async () => {
      const res = await apiClient.api.org.current.$get();
      return res.json();
    },
  });

  // organization.create() auto-activates the new org server-side
  // (sets session.activeOrganizationId) unless
  // keepCurrentActiveOrganization is passed — we don't pass it, so the
  // backend session changes immediately. Without also invalidating
  // ["org", "current"] here, this component's "Active org" label and
  // the (active) tag in the list below would keep showing the old org
  // until some unrelated refetch happened to fire, even though the
  // switch already succeeded server-side.
  async function createOrg() {
    if (!newOrgName.trim()) return;
    await authClient.organization.create({
      name: newOrgName,
      slug: newOrgName.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-"),
    });
    setNewOrgName("");
    refetchOrgs();
    queryClient.invalidateQueries({ queryKey: ["org", "current"] });
  }

  // Bug 2 fix: use Better Auth's own organization.setActive() — not a
  // custom backend write. An earlier version of this template wrote
  // session.activeOrganizationId directly with Drizzle, which looked
  // like a reasonable workaround but is actually always wrong once
  // secondaryStorage (KV) is configured (see the comment on
  // secondaryStorage in auth.ts): Better Auth's getSession() reads the
  // session from KV, not Postgres, whenever a KV entry exists, so a
  // raw DB write is invisible to every subsequent read — the switch
  // looks like it worked (the write succeeds) but the very next
  // request still resolves the old org. organization.setActive() goes
  // through Better Auth's own updateSession(), which updates
  // whichever store is authoritative (KV here) instead of guessing.
  //
  // Still force a full page reload after — not client-side router
  // navigation, which would just read the stale in-memory session.
  // Use location.reload(), not `location.href = location.href`: when
  // the URL doesn't actually change (switching org from the same
  // page), some browsers (Firefox included) treat that assignment as
  // a no-op and never reload at all, silently leaving stale state on
  // screen even though the switch succeeded.
  async function switchOrg(organizationId: string) {
    setSwitching(organizationId);
    const { error } = await authClient.organization.setActive({ organizationId });
    if (!error) {
      window.location.reload();
    } else {
      setSwitching(null);
    }
  }

  return (
    <div>
      <p>Signed in as {userEmail}</p>
      <button onClick={() => signOut()}>Sign out</button>

      <h2>Organizations</h2>
      <p>
        Active org: {current?.organization ? current.organization.name : "none"}
      </p>
      <ul>
        {organizations?.map((org) => (
          <li key={org.id}>
            {org.name}{" "}
            {current?.organization?.id === org.id ? (
              "(active)"
            ) : (
              <button disabled={switching === org.id} onClick={() => switchOrg(org.id)}>
                {switching === org.id ? "Switching..." : "Switch to this org"}
              </button>
            )}
          </li>
        ))}
      </ul>

      <input
        value={newOrgName}
        onChange={(e) => setNewOrgName(e.target.value)}
        placeholder="New organization name"
      />
      <button onClick={createOrg}>Create organization</button>

      {current?.organization ? <MemberManagement /> : null}
    </div>
  );
}

// Members + pending invitations for whichever org is currently active.
// useActiveOrganization() re-fetches automatically whenever an
// invite/remove/role-change/accept-invitation call goes through the
// authClient (see the plugin's atomListeners), so no manual refetch
// wiring is needed here — unlike the org list above, which is plain
// TanStack Query and does need refetch() called explicitly.
function MemberManagement() {
  const { data: org, isPending } = useActiveOrganization();
  const { data: activeMember } = useActiveMember();
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRole, setInviteRole] = useState<"admin" | "member">("member");
  const [busy, setBusy] = useState<string | null>(null);

  // Only owner/admin can invite, remove members, or change roles — the
  // plugin enforces this server-side regardless of what this component
  // shows; hiding the controls for "member" is just UX, not the actual
  // access boundary.
  const canManage = activeMember?.role === "owner" || activeMember?.role === "admin";

  if (isPending || !org) return null;

  async function invite() {
    if (!inviteEmail.trim()) return;
    setBusy("invite");
    await authClient.organization.inviteMember({
      email: inviteEmail.trim(),
      role: inviteRole,
    });
    setInviteEmail("");
    setBusy(null);
  }

  async function removeMember(memberId: string) {
    setBusy(memberId);
    await authClient.organization.removeMember({ memberIdOrEmail: memberId });
    setBusy(null);
  }

  async function changeRole(memberId: string, role: "admin" | "member") {
    setBusy(memberId);
    await authClient.organization.updateMemberRole({ memberId, role });
    setBusy(null);
  }

  async function cancelInvitation(invitationId: string) {
    setBusy(invitationId);
    await authClient.organization.cancelInvitation({ invitationId });
    setBusy(null);
  }

  return (
    <div>
      <h2>Members of {org.name}</h2>
      <ul>
        {org.members.map((member) => (
          <li key={member.id}>
            {member.user.email} — {member.role}
            {canManage && member.role !== "owner" && (
              <>
                {" "}
                <select
                  value={member.role}
                  disabled={busy === member.id}
                  onChange={(e) => changeRole(member.id, e.target.value as "admin" | "member")}
                >
                  <option value="member">member</option>
                  <option value="admin">admin</option>
                </select>{" "}
                <button disabled={busy === member.id} onClick={() => removeMember(member.id)}>
                  Remove
                </button>
              </>
            )}
          </li>
        ))}
      </ul>

      {canManage && (
        <>
          <h3>Invite someone</h3>
          <input
            type="email"
            value={inviteEmail}
            onChange={(e) => setInviteEmail(e.target.value)}
            placeholder="email@example.com"
          />
          <select value={inviteRole} onChange={(e) => setInviteRole(e.target.value as "admin" | "member")}>
            <option value="member">member</option>
            <option value="admin">admin</option>
          </select>
          <button disabled={busy === "invite"} onClick={invite}>
            Invite
          </button>
          {/* Delivered by email if this project has an email provider
              set up and configured (see backend/src/email/client.ts) —
              otherwise the accept link is logged to the backend's
              console instead, so invites stay usable in local dev
              either way. */}
          <p>
            <em>Pending invitations:</em>
          </p>
          <ul>
            {org.invitations
              .filter((inv) => inv.status === "pending")
              .map((inv) => (
                <li key={inv.id}>
                  {inv.email} ({inv.role}){" "}
                  <button disabled={busy === inv.id} onClick={() => cancelInvitation(inv.id)}>
                    Cancel
                  </button>
                </li>
              ))}
          </ul>
        </>
      )}
    </div>
  );
}
