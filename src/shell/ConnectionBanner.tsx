import { useEffect, useState } from "react";

import { reconnectHost } from "@/runtime/boot";
import { orderEnvironments, useAppStore, type AppState, type EnvironmentState } from "@/runtime/store";
import { Spinner } from "@/ui/spinner";

/** Hide brief network hiccups and mobile wake handoffs so the app feels local instead of flashing banners. */
const RECONNECT_GRACE_MS = 4_000;

/**
 * One degraded host: its name, why it is away, and a one-tap way back. A transient `reconnecting` blip stays hidden
 * for a grace period; `offline` or a known error shows at once.
 */
function HostRow({ env }: { env: EnvironmentState }) {
  const reconnecting = env.status === "reconnecting" && !env.lastError;
  const [delayed, setDelayed] = useState(false);

  useEffect(() => {
    if (!reconnecting) return;
    const timer = setTimeout(() => setDelayed(true), RECONNECT_GRACE_MS);
    return () => {
      clearTimeout(timer);
      setDelayed(false);
    };
  }, [reconnecting]);

  if (reconnecting && !delayed) return null;

  const reason = env.lastError ?? (env.status === "offline" ? "Offline" : "Reconnecting…");
  return (
    <div
      role="status"
      className="flex shrink-0 items-center justify-center gap-2 bg-notice px-3 py-1 text-xs text-warning"
    >
      {env.status === "reconnecting" ? <Spinner className="size-[13px] shrink-0" /> : null}
      <span className="min-w-0 truncate">
        <span className="font-medium">{env.name}</span> · {reason}
      </span>
      <button
        type="button"
        onClick={() => reconnectHost(env.id)}
        className="shrink-0 rounded px-1.5 py-0.5 font-medium underline decoration-warning/40 underline-offset-2 hover:bg-warning/10"
      >
        Reconnect
      </button>
    </div>
  );
}

/** The strip for when no host is mounted to report for itself: the whole app is simply away. */
function GlobalStrip({ status }: { status: AppState["status"] }) {
  const [delayed, setDelayed] = useState(false);

  useEffect(() => {
    if (status !== "reconnecting") return;
    const timer = setTimeout(() => setDelayed(true), RECONNECT_GRACE_MS);
    return () => {
      clearTimeout(timer);
      setDelayed(false);
    };
  }, [status]);

  if (status === "open" || status === "connecting") return null;
  if (status === "reconnecting" && !delayed) return null;

  return (
    <div
      role="status"
      className="flex shrink-0 items-center justify-center gap-2 bg-notice px-3 py-1 text-xs text-warning"
    >
      <Spinner className="size-3.5" />
      {status === "offline" ? "Offline. Still trying to reach the host…" : "Reconnecting to the host…"}
    </div>
  );
}

/**
 * A strip above the panels for every host that is away, each with its own grace period and Reconnect button — even
 * while another host is still open and the workspace as a whole reads fine. The workspace stays readable; it is just
 * stale for the hosts listed here.
 */
export function ConnectionBanner() {
  const environments = useAppStore((state) => state.environments);
  const status = useAppStore((state) => state.status);
  const degraded = orderEnvironments(environments).filter(
    (env) =>
      env.status === "reconnecting" ||
      env.status === "offline" ||
      (Boolean(env.lastError) && env.status !== "open" && env.status !== "connecting"),
  );

  if (degraded.length === 0) return <GlobalStrip status={status} />;

  // Each row is its own strip, so a host still inside its grace period leaves no empty bar behind.
  return (
    <>
      {degraded.map((env) => (
        <HostRow key={env.id} env={env} />
      ))}
    </>
  );
}
