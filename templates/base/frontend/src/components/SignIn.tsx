// @auth:email-otp:start
import { useState } from "react";
// @auth:email-otp:end
import { authClient } from "../lib/auth-client";

// Signed-out view, shared by routes/index.tsx in both tenant modes.
// Shows whichever sign-in methods this project was scaffolded with
// (Google, email code, or both). Every method ends the same way: the
// backend sets an HTTP-only session cookie and useSession() picks it
// up — no token ever passes through this component.
//
// `callbackURL` is where Google's OAuth round trip lands afterwards
// (defaults to the frontend's root). Email-code sign-in never leaves
// the page, so it doesn't need one.
export function SignIn({ callbackURL }: { callbackURL?: string }) {
  return (
    <div>
      {/* @auth:google:start */}
      <button
        onClick={() =>
          authClient.signIn.social({
            provider: "google",
            // Without an explicit callbackURL, Better Auth redirects
            // back to the backend origin after the OAuth round trip —
            // see docs/AGENT_RULES.md.
            callbackURL: callbackURL ?? window.location.origin,
          })
        }
      >
        Sign in with Google
      </button>
      {/* @auth:google:end */}
      {/* @auth:google+email-otp:start */}
      <p>or</p>
      {/* @auth:google+email-otp:end */}
      {/* @auth:email-otp:start */}
      <EmailCodeSignIn />
      {/* @auth:email-otp:end */}
    </div>
  );
}
// @auth:email-otp:start

// Two steps, both Better Auth endpoints (see backend/src/auth/email-otp.ts):
//   1. sendVerificationOtp({ email, type: "sign-in" }) → code emailed
//   2. signIn.emailOtp({ email, otp }) → session cookie set; the user
//      is created on first sign-in.
function EmailCodeSignIn() {
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [step, setStep] = useState<"email" | "code">("email");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function sendCode(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const { error } = await authClient.emailOtp.sendVerificationOtp({
      email: email.trim(),
      type: "sign-in",
    });
    setBusy(false);
    if (error) {
      // 429 = the per-IP limit in email-otp.ts (3 sends per minute).
      setError(error.status === 429 ? "Too many requests — wait a minute and try again." : error.message ?? "Couldn't send the code.");
      return;
    }
    setCode("");
    setStep("code");
  }

  async function verifyCode(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const { error } = await authClient.signIn.emailOtp({
      email: email.trim(),
      otp: code.trim(),
    });
    setBusy(false);
    if (error) {
      // 429 = the per-IP limit on sign-in attempts (3 per minute, same
      // as sending). Otherwise a wrong/expired code, or one that's used
      // up its 3 attempts — the message says which.
      setError(error.status === 429 ? "Too many attempts — wait a minute and try again." : error.message ?? "That code didn't work.");
    }
    // On success there's nothing to do here: the backend set the
    // session cookie and useSession() re-renders the page signed in.
  }

  if (step === "email") {
    return (
      <form onSubmit={sendCode}>
        <input
          type="email"
          required
          autoComplete="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          placeholder="you@example.com"
        />
        <button type="submit" disabled={busy}>
          {busy ? "Sending..." : "Email me a sign-in code"}
        </button>
        {error && <p role="alert">{error}</p>}
      </form>
    );
  }

  return (
    <form onSubmit={verifyCode}>
      <p>We sent a 6-digit code to {email}. It expires in 5 minutes.</p>
      <input
        inputMode="numeric"
        autoComplete="one-time-code"
        pattern="[0-9]{6}"
        maxLength={6}
        required
        value={code}
        onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))}
        placeholder="123456"
      />
      <button type="submit" disabled={busy}>
        {busy ? "Checking..." : "Sign in"}
      </button>
      <button type="button" disabled={busy} onClick={() => setStep("email")}>
        Use a different email / resend
      </button>
      {error && <p role="alert">{error}</p>}
    </form>
  );
}
// @auth:email-otp:end
