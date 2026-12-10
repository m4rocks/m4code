import { Brain } from "lucide-react";

import { cn } from "@/lib/utils";
import {
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "@/ui/trace";

import { ChatMarkdown } from "../markdown/ChatMarkdown";
import { renderedPreview } from "../markdown/markdown.logic";

/**
 * One thought, as shadcn's AI Elements draw reasoning on their `trace`: a brain, `Thinking` shimmering while it
 * streams and `Thought` once it is done, a one-line preview while it is closed, and the chevron. Opened, the whole of
 * the thinking sits under the trace's rail, markdown and all. It stays open while it streams; otherwise open or
 * closed is the timeline's to keep (`expand`).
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
  // As AI Elements' reasoning does: open while the thinking streams, back to the reader's choice once it is done.
  const shown = open || streaming;
  const preview = shown ? "" : renderedPreview(text);
  const line = (
    <TraceLine status={streaming ? "running" : undefined}>
      <TraceIcon>
        <Brain />
      </TraceIcon>
      <TraceTitle className="shrink-0">{streaming ? "Thinking" : "Thought"}</TraceTitle>
      {preview.length > 0 ? (
        <TraceDescription className="min-w-0 shrink truncate">{preview}</TraceDescription>
      ) : null}
    </TraceLine>
  );
  if (!collapsible) return <div className={cn("flex min-w-0 py-1", className)}>{line}</div>;
  return (
    <TraceCollapsible open={shown} onOpenChange={onToggle} className={cn("py-1", className)}>
      <TraceCollapsibleTrigger aria-label={shown ? "Hide this thought" : "Show this thought"}>
        {line}
      </TraceCollapsibleTrigger>
      <TraceCollapsibleContent>
        <ChatMarkdown text={text} className="text-[13px]" />
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
}
