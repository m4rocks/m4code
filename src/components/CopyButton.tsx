import { Check, Copy } from "lucide-react";

import { useCopy } from "@/chat/actions";
import { cn } from "@/lib/utils";
import { Button } from "@/ui/button";

/** Copies `value`, and shows a check for a moment once it has. */
export function CopyButton({ value, label, className }: { value: string; label: string; className?: string }) {
  const [copied, copy] = useCopy(value);
  const Icon = copied ? Check : Copy;
  return (
    <Button
      type="button"
      size="icon-xs"
      variant="ghost"
      aria-label={label}
      title={label}
      onClick={copy}
      className={className}
    >
      <Icon aria-hidden className={cn("size-[15px]", copied && "text-state-open")} />
    </Button>
  );
}
