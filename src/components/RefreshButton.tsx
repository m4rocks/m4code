import { RefreshCw } from "lucide-react";
import { useState } from "react";

import { cn } from "@/lib/utils";
import { Button } from "@/ui/button";

/**
 * The one refresh control: a quiet icon button whose arrows turn while the refresh runs, whether the click started it
 * (`onRefresh` returns a promise) or something else did (`busy`, such as a query refetching on its own).
 */
export function RefreshButton({
  label,
  onRefresh,
  busy = false,
  className,
}: {
  label: string;
  onRefresh: () => unknown;
  busy?: boolean;
  className?: string;
}) {
  const [running, setRunning] = useState(false);
  const spinning = busy || running;
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      aria-label={label}
      aria-busy={spinning}
      title={label}
      disabled={spinning}
      onClick={() => {
        setRunning(true);
        void Promise.resolve(onRefresh()).finally(() => setRunning(false));
      }}
      className={cn("text-muted-foreground hover:text-foreground disabled:opacity-100", className)}
    >
      <RefreshCw aria-hidden className={cn(spinning && "animate-spin")} />
    </Button>
  );
}
