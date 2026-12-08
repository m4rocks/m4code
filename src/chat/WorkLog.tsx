import type { ReactNode } from "react";

import { cn } from "@/lib/utils";

/**
 * The shapes the timeline's work log is built from: a vertical list of one-line rows, and the monospace block a
 * command, its output or a read file appears in.
 */

export function WorkLogList({ children }: { children: ReactNode }) {
  return <div className="flex min-w-0 flex-col">{children}</div>;
}

/** A monospace block for a command, stdout or a file path's contents. */
export function WorkLogCode({
  text,
  tone = "default",
  maxHeight = "16rem",
}: {
  text: string;
  tone?: "default" | "failed";
  maxHeight?: string;
}) {
  return (
    <pre
      style={{ maxHeight }}
      className={cn(
        "overflow-auto rounded-md border border-border/60 bg-inset px-2 py-1.5 font-mono text-xs leading-relaxed break-words whitespace-pre-wrap select-text",
        tone === "failed" ? "text-destructive" : "text-foreground/85",
      )}
    >
      {text}
    </pre>
  );
}
