/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_API_URL: string;
  // Present only when the project was scaffolded with the "browser push"
  // notification mode. NotificationBell / lib/push.ts guard on it, so an
  // in-app-only build (where it's undefined) just never offers push.
  readonly VITE_VAPID_PUBLIC_KEY?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
