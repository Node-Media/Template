import { createAuthClient } from "better-auth/react";
// @auth:email-otp:start
import { emailOTPClient } from "better-auth/client/plugins";
// @auth:email-otp:end
import { organizationClient } from "better-auth/client/plugins";

// Talks only to the backend's session endpoints (mounted at
// /api/auth/*) — never touches the database or auth server-side logic
// directly. Session is an HTTP-only cookie set by the backend; this
// client never sees or stores the token itself.
export const authClient = createAuthClient({
  baseURL: import.meta.env.VITE_API_URL,
  fetchOptions: {
    credentials: "include",
  },
  plugins: [
    organizationClient(),
    // @auth:email-otp:start
    // Email-code sign-in: authClient.emailOtp.sendVerificationOtp() +
    // signIn.emailOtp() — see components/SignIn.tsx.
    emailOTPClient(),
    // @auth:email-otp:end
  ],
});

export const {
  signIn,
  signOut,
  useSession,
  useListOrganizations,
  // Full org (members + pending invitations) and the caller's own
  // membership row (id, role) in whichever org is currently active.
  useActiveOrganization,
  useActiveMember,
} = authClient;
