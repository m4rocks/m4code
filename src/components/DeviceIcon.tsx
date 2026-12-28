import { Globe, Laptop, Monitor, Server, Smartphone, type LucideIcon } from "lucide-react";

import type { ClientKind } from "@/protocol/ClientKind";
import { machineOf, useAppStore } from "@/runtime/store";

/** The icon of a paired client that is no desktop of its own. */
const CLIENTS: Record<ClientKind, LucideIcon> = { browser: Globe, mobile: Smartphone, desktop: Monitor };

export function ClientIcon({ kind, className }: { kind: ClientKind; className?: string }) {
  const Icon = CLIENTS[kind];
  return <Icon aria-hidden className={className} />;
}

/** The icon of a desktop that runs m4code: a laptop, a desktop or a server, as the computer itself says. */
export function DeviceIcon({ hostId, name, className }: { hostId: string | null | undefined; name: string; className?: string }) {
  const machine = useAppStore((state) => (hostId ? machineOf(state, hostId) : null));
  // An m4code from before it said so leaves the name to go by.
  const laptop = machine === null ? /laptop|book/i.test(name) : machine === "laptop";
  const Icon = machine === "server" ? Server : laptop ? Laptop : Monitor;
  return <Icon aria-hidden className={className} />;
}
