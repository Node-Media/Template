import { createRootRoute, Outlet } from "@tanstack/react-router";
import { NotificationBell } from "../components/NotificationBell";

// Overridden by the notification module (spec section 8 step 5) to mount
// the bell on every route. It renders inside main.tsx's
// QueryClientProvider, so the bell's useQuery works with no other wiring.
export const Route = createRootRoute({
  component: RootLayout,
});

function RootLayout() {
  return (
    <>
      <NotificationBell />
      <Outlet />
    </>
  );
}
