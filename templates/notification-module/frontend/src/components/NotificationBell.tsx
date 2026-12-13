import { useEffect, useRef, useState, type CSSProperties } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiClient } from "../lib/api-client";
import { useSession } from "../lib/auth-client";
import { enableBrowserPush, getPushPermission, getPushSupported } from "../lib/push";

// Background poll interval. TanStack Query's refetch-on-window-focus
// already updates the bell instantly when the user comes back to the
// tab, so this is only a backstop for a tab left open and idle — bump it
// freely (or set to `false` to disable background polling entirely).
const NOTIFICATION_POLL_MS = 60_000;

const VAPID_PUBLIC_KEY = import.meta.env.VITE_VAPID_PUBLIC_KEY;

export function NotificationBell() {
  const { data: session } = useSession();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  const query = useQuery({
    queryKey: ["notifications"],
    enabled: !!session?.user,
    refetchInterval: NOTIFICATION_POLL_MS,
    refetchIntervalInBackground: false,
    queryFn: async () => {
      const res = await apiClient.api.notifications.list.$get();
      if (!res.ok) return { items: [], unread: 0 };
      return res.json();
    },
  });

  const markRead = useMutation({
    mutationFn: async (payload: { id?: string; all?: boolean }) => {
      await apiClient.api.notifications.read.$post({ json: payload });
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["notifications"] }),
  });

  const enablePush = useMutation({
    mutationFn: () => enableBrowserPush(VAPID_PUBLIC_KEY as string),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["notifications"] }),
  });

  const items = query.data?.items ?? [];
  const unread = query.data?.unread ?? 0;
  const canOfferPush =
    !!VAPID_PUBLIC_KEY && getPushSupported() && getPushPermission() !== "granted";

  // Mark-read happens on CLOSE, so items stay highlighted while the panel
  // is open (marking on open would grey everything before it's read).
  function close() {
    setOpen(false);
    if (unread > 0) markRead.mutate({ all: true });
  }

  // Dismiss on outside click / Escape while open.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, unread]);

  if (!session?.user) return null;

  return (
    <div style={styles.wrap} ref={wrapRef}>
      <button
        style={styles.bell}
        aria-label="Notifications"
        onClick={() => (open ? close() : setOpen(true))}
      >
        <span aria-hidden>🔔</span>
        {unread > 0 ? <span style={styles.badge}>{unread > 9 ? "9+" : unread}</span> : null}
      </button>

      {open ? (
        <div style={styles.panel}>
          {canOfferPush ? (
            <button
              style={styles.pushBtn}
              disabled={enablePush.isPending}
              onClick={() => enablePush.mutate()}
            >
              {enablePush.isPending ? "…" : "Enable browser notifications"}
            </button>
          ) : null}
          {enablePush.isError ? (
            <p style={styles.error}>{(enablePush.error as Error).message}</p>
          ) : null}

          {items.length === 0 ? (
            <p style={styles.empty}>No notifications.</p>
          ) : (
            <ul style={styles.list}>
              {items.map((n) => (
                <li key={n.id} style={{ ...styles.row, opacity: n.read ? 0.55 : 1 }}>
                  <strong style={styles.rowTitle}>{n.title}</strong>
                  {n.body ? <span style={styles.rowBody}>{n.body}</span> : null}
                  <span style={styles.rowTime}>{new Date(n.createdAt).toLocaleString()}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}
    </div>
  );
}

const styles: Record<string, CSSProperties> = {
  wrap: { position: "fixed", top: 12, right: 12, zIndex: 1000 },
  bell: { position: "relative", fontSize: 18, padding: "6px 10px", cursor: "pointer" },
  badge: {
    position: "absolute",
    top: -4,
    right: -4,
    background: "crimson",
    color: "#fff",
    borderRadius: 10,
    fontSize: 10,
    lineHeight: "14px",
    padding: "0 5px",
  },
  panel: {
    position: "absolute",
    right: 0,
    marginTop: 6,
    width: 300,
    maxHeight: 420,
    overflowY: "auto",
    background: "#fff",
    border: "1px solid #ddd",
    borderRadius: 8,
    boxShadow: "0 6px 24px rgba(0,0,0,0.12)",
  },
  pushBtn: {
    width: "100%",
    padding: 8,
    border: "none",
    borderBottom: "1px solid #eee",
    background: "#f6f6f6",
    cursor: "pointer",
  },
  error: { margin: 0, padding: "6px 12px", color: "crimson", fontSize: 12 },
  empty: { padding: 12, margin: 0, color: "#666" },
  list: { listStyle: "none", margin: 0, padding: 0 },
  row: { padding: "10px 12px", borderBottom: "1px solid #f0f0f0" },
  rowTitle: { display: "block" },
  rowBody: { fontSize: 13 },
  rowTime: { display: "block", fontSize: 11, color: "#999" },
};
