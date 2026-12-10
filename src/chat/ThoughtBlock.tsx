import { CircleCheck } from "lucide-react";

import { cn } from "@/lib/utils";
import { Spinner } from "@/ui/spinner";

import { ChatMarkdown } from "./ChatMarkdown";
import { renderedPreview } from "./markdown.logic";
import { TraceChevron, TraceContent, TraceDescription, TraceLeading, TraceLine, TraceTitle } from "./Trace";

/**
 * One thought, the old app's `Reasoning` block: a circle check (or a spinner while it streams), the word "Thought",
 * a one-line preview of the text while it is closed, and a chevron. Opened, the thinking sits under the trace rail
 * at 12px, the whole of it, markdown and all.
 */
export function ThoughtBlock({
  text,
  open,
  streaming,
  onToggle,
  className,
}: {
  text: string;
  open: boolean;
  streaming: boolean;
  onToggle: () => void;
  className?: string;
}) {
  const collapsible = text.trim().length > 0;
  const preview = open ? "" : renderedPreview(text);
  const title = streaming ? "Thinking…" : "Thought";
  return (
    <div className={cn("flex min-w-0 flex-col", className)}>
      <TraceLine
        collapsible={collapsible}
        open={open}
        onToggle={onToggle}
        label={open ? "Hide this thought" : "Show this thought"}
      >
        <TraceLeading>
          {streaming ? (
            <Spinner className="size-[13px] text-muted-foreground" />
          ) : (
            <CircleCheck
              className={cn(
                "size-[13.5px]",
                open ? "text-muted-foreground" : "text-subtle-foreground",
              )}
              aria-hidden
            />
          )}
        </TraceLeading>
        <TraceTitle
          withDescription={preview.length > 0}
          className={cn(
            streaming
              ? "font-medium text-busy"
              : open
                ? "text-muted-foreground"
                : "text-subtle-foreground",
          )}
        >
          {title}
        </TraceTitle>
        {preview.length > 0 ? <TraceDescription>{preview}</TraceDescription> : null}
        <TraceChevron open={open} />
      </TraceLine>
      {open && collapsible ? (
        <TraceContent>
          <div className="py-[2px] text-[13px] text-foreground">
            <ChatMarkdown text={text} className="text-[13px]" />
          </div>
        </TraceContent>
      ) : null}
    </div>
  );
}
