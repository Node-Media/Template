import { hc } from "hono/client";
import type { AppType } from "../../../backend/src/index";

// Bug 3 fix / type-drift guard: imports the backend's app *type* only
// (zero runtime cost, no code from backend/ is bundled). All backend
// calls must go through this typed client — raw fetch() to API routes
// is not allowed, since it silently loses type safety on response shape.
//
// Gotcha: this is a type-only cross-folder import. Don't add an
// include/exclude pattern to tsconfig.json that excludes the
// backend/ path, or this import silently fails.
export const apiClient = hc<AppType>(import.meta.env.VITE_API_URL, {
  init: {
    credentials: "include",
  },
});
