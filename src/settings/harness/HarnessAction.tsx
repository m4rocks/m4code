import { Download, LogIn, RefreshCw } from "lucide-react";
import { type ComponentProps } from "react";

import { LazyBoundary } from "@/components/LazyBoundary";
import { lazyPart } from "@/lib/lazyPart";
import type { HarnessTerminalAction } from "@/components/HarnessTerminalDialog";
import { cn } from "@/lib/utils";
import type { Harness } from "@/protocol/Harness";
import { Button } from "@/ui/button";

// xterm comes with it, so it loads when an install or sign-in first opens a terminal, not with the app.
const Dialog = lazyPart(() => import("@/components/HarnessTerminalDialog").then((m) => m.HarnessTerminalDialog));

/** The terminal an install, update or sign-in runs in, while there is an `action`. */
export function HarnessTerminal({ action, ...props }: ComponentProps<typeof Dialog>) {
  return action === null ? null : (
    <LazyBoundary fallback={null}>
      <Dialog action={action} {...props} />
    </LazyBoundary>
  );
}

const ACTIONS: Record<HarnessTerminalAction["kind"], { label: string; aria: (name: string) => string; icon: typeof Download }> = {
  install: { label: "Install", aria: (name) => `Install ${name}`, icon: Download },
  update: { label: "Update", aria: (name) => `Update ${name}`, icon: Download },
  signIn: { label: "Sign in", aria: (name) => `Sign in to ${name}`, icon: LogIn },
  switchAccount: { label: "Switch account", aria: (name) => `Switch ${name} account`, icon: RefreshCw },
};

/** A button that runs one of a harness's terminal actions. */
export function HarnessActionButton({ harness, name, kind, onAction, bare = false, className, ...button }: {
  harness: Harness;
  name: string;
  kind: HarnessTerminalAction["kind"];
  onAction: (action: HarnessTerminalAction) => void;
  /** Without its icon. */
  bare?: boolean;
} & Pick<ComponentProps<typeof Button>, "variant" | "title" | "disabled" | "className">) {
  const { label, aria, icon: Icon } = ACTIONS[kind];
  return (
    <Button
      type="button"
      variant="outline"
      size="xs"
      aria-label={aria(name)}
      onClick={() => onAction({ harness, name, kind })}
      className={cn("gap-1", className)}
      {...button}
    >
      {bare ? null : <Icon aria-hidden className="size-3" />}
      {label}
    </Button>
  );
}
