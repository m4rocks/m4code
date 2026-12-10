import { RefreshCw } from "lucide-react";
import { useState } from "react";

import { cn } from "@/lib/utils";
import { Button } from "@/ui/button";
import { Spinner } from "@/ui/spinner";

/**
 * The one refresh control: a quiet icon button that shows a spinner while the refresh runs, whether the click started it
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
      {spinning ? <Spinner className="size-[13px]" /> : <RefreshCw aria-hidden />}
    </Button>
  );
}
