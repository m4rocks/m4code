import { useQuery } from "@tanstack/react-query";
import { Brackets, Clock, FileText, Globe, PanelRightOpen, Pencil, Search, Terminal, type LucideIcon } from "lucide-react";
import { createElement, memo, useState } from "react";
import { shallow } from "zustand/shallow";

import { LazyBoundary } from "@/components/LazyBoundary";
import { HarnessLogo } from "@/components/HarnessLogo";
import { ImageViewer } from "@/components/ImageViewer";
import { M4codeLogo } from "@/components/M4codeLogo";
import { cn } from "@/lib/utils";
import { lazyWarm } from "@/lib/warm";
import { loadToolImage } from "@/runtime/details";
import { useShellLayout } from "@/shell/layout";
import type { Harness } from "@/protocol/Harness";
import type { ToolCall } from "@/protocol/ToolCall";
import { Button } from "@/ui/button";
import { Spinner } from "@/ui/spinner";
import {
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "@/ui/trace";

import { linkBase, openFile } from "../actions";
import { formatDuration } from "./status.logic";
import { CodeBlock } from "../markdown/CodeBlock";
import {
  hasToolDetails,
  isHarnessStartCall,
  isM4codeToolCall,
  labeledOutput,
  locationLabel,
  titleInCwd,
  toolTextContent,
} from "./timeline.logic";

/**
 * One tool call, as shadcn's AI Elements draw a tool on their `trace`: the icon of its kind, the title with the
 * session's own folder cut off, shimmering while the call runs and red once it failed, then how long it took and its
 * exit code, and the chevron. Up to two location chips that open the file at that line sit beside the line, outside
 * its toggle. What the call carries (the command, stdout, stderr, a request and response, a screenshot, a diff) opens
 * in full under the trace's rail.
 */

const KIND_ICONS = new Map<string, LucideIcon>([
  ["execute", Terminal],
  ["read", FileText],
  ["edit", Pencil],
  ["delete", Pencil],
  ["move", Pencil],
  ["search", Search],
  ["fetch", Globe],
  ["think", Clock],
]);

export function ToolGlyph({ call, harness }: { call: ToolCall; harness?: Harness }) {
  if (harness !== undefined && isHarnessStartCall(call)) {
    return <HarnessLogo harness={harness} size={14} className="size-3.5" />;
  }
  if (isM4codeToolCall(call)) return <M4codeLogo />;
  return createElement(KIND_ICONS.get(call.kind) ?? Brackets, { "aria-hidden": true });
}

const CHIP = "h-6 shrink-0 rounded-md px-1.5 text-xs text-subtle-foreground transition-colors hover:text-foreground";

// The diff renderer is the largest library the conversation uses; it loads once the app is idle, not with it.
const DiffView = lazyWarm(() => import("../markdown/DiffView").then((m) => m.DiffView));

/** A tool screenshot at its display size; clicking it opens the pane-sized lightbox the old app had. */
function ToolImage({
  part,
  source,
  onOpen,
}: {
  part: { mime: string; data: string };
  /** Where a picture that came without its data is asked for. */
  source: { threadId: string; toolId: string; part: number };
  onOpen: (part: { mime: string; data: string }) => void;
}) {
  const shown = /^image\/(png|jpeg|webp)$/.test(part.mime);
  const fetched = useQuery({
    queryKey: ["tool-image", source.threadId, source.toolId, source.part],
    queryFn: () => loadToolImage(source.threadId, source.toolId, source.part),
    enabled: shown && part.data === "",
    staleTime: Infinity,
    retry: false,
  });
  if (!shown) return null;
  const data = part.data || fetched.data;
  if (!data) {
    return (
      <div className="flex h-[140px] w-[240px] max-w-full flex-col items-center justify-center gap-2 rounded-sm bg-card px-3 text-center text-xs text-muted-foreground">
        {fetched.isError && !fetched.isFetching ? (
          <>
            <p>{fetched.error.message}</p>
            <Button size="sm" variant="secondary" onClick={() => void fetched.refetch()}>
              Try again
            </Button>
          </>
        ) : (
          <Spinner aria-label="Loading the picture" />
        )}
      </div>
    );
  }
  return (
    <button
      type="button"
      aria-label="Open the picture"
      onClick={() => onOpen({ mime: part.mime, data })}
      className="w-[240px] max-w-full overflow-hidden rounded-sm bg-card"
    >
      <img
        src={`data:${part.mime};base64,${data}`}
        alt=""
        className="h-[140px] w-full object-contain"
      />
    </button>
  );
}

interface ToolCardProps {
  call: ToolCall;
  open: boolean;
  cwd: string | null;
  threadId: string;
  /** Shown in a subagent pane, which opens no pane of its own. */
  readOnly?: boolean;
  harness?: Harness;
  onToggle: () => void;
}

export const ToolCard = memo(function ToolCard({
  call,
  open,
  cwd,
  threadId,
  readOnly = false,
  harness,
  onToggle,
}: ToolCardProps) {
  const [lightbox, setLightbox] = useState<{ mime: string; data: string } | null>(null);
  const details = call.details;
  const expandable = hasToolDetails(call);
  const title = titleInCwd(call, cwd);
  const locations = call.locations.slice(0, 2);
  const showContent = open && expandable;

  const status = ({ Running: "running", Failed: "error", Pending: "pending", Done: undefined, Ended: undefined } as const)[call.status];
  const elapsed = details?.elapsed_ms ?? null;
  const exitCode = details?.exit_code ?? null;
  const facts = [elapsed !== null && formatDuration(elapsed), call.status === "Ended" && "ended"].filter(Boolean);
  const line = (
    <TraceLine status={status}>
      <TraceIcon>
        <ToolGlyph call={call} harness={harness} />
      </TraceIcon>
      <TraceTitle>{title}</TraceTitle>
      {facts.length > 0 ? <TraceDescription>{facts.join(" · ")}</TraceDescription> : null}
      {exitCode !== null ? (
        <TraceDescription className={exitCode === 0 ? "text-success/80" : "text-destructive"}>
          {`Exit ${exitCode}`}
        </TraceDescription>
      ) : null}
    </TraceLine>
  );
  const subagentTarget =
    call.child_thread_id
      ? { kind: "subagent" as const, threadId: call.child_thread_id }
      : call.subagent !== null && !readOnly
        ? { kind: "subagent" as const, threadId, toolCallId: call.id }
        : null;
  const chips =
    locations.length > 0 || subagentTarget !== null ? (
      <span className="flex min-w-0 shrink-0 items-center gap-1">
        {subagentTarget !== null ? (
          <button
            type="button"
            title="Inspect subagent in split pane"
            onClick={(event) => {
              event.stopPropagation();
              useShellLayout.getState().openSplit(subagentTarget);
            }}
            className={cn(CHIP, "inline-flex cursor-pointer items-center gap-1")}
          >
            <PanelRightOpen className="size-3" aria-hidden />
            Inspect
          </button>
        ) : null}
        {locations.map(([path, lineAt], index) => (
          <button
            key={`${path}:${lineAt ?? ""}:${index}`}
            type="button"
            title={`Open ${path}`}
            onClick={(event) => {
              event.stopPropagation();
              openFile(path, linkBase(threadId).hostId);
            }}
            className={cn(CHIP, "max-w-[240px] overflow-hidden font-mono text-ellipsis whitespace-nowrap")}
          >
            {locationLabel(path, lineAt, index === 0 ? (details?.end_line ?? null) : null, cwd)}
          </button>
        ))}
      </span>
    ) : null;

  return (
    <TraceCollapsible
      open={showContent}
      onOpenChange={() => {
        if (expandable) onToggle();
      }}
      className="relative py-1"
    >
      <div className="flex min-w-0 items-center gap-2">
        {expandable ? (
          <TraceCollapsibleTrigger
            className="min-w-0"
            aria-label={`${title}${open ? ", hide the details" : ", show the details"}`}
          >
            {line}
          </TraceCollapsibleTrigger>
        ) : (
          <div className="flex min-w-0">{line}</div>
        )}
        {chips}
      </div>
      {expandable ? (
        <TraceCollapsibleContent>
          <div className="flex flex-col gap-2 py-1">
            {details?.command ? <CodeBlock text={details.command} /> : null}
            {labeledOutput(call).map(([label, text]) => <CodeBlock key={label} label={label} text={text} />)}
            {toolTextContent(call).map((text, index) => <CodeBlock key={index} text={text} />)}
            {call.content.map((part, index) =>
              "Diff" in part ? (
                <LazyBoundary key={index} fallback={null}>
                  <DiffView path={part.Diff.path} before={part.Diff.old} after={part.Diff.new} />
                </LazyBoundary>
              ) : "Image" in part ? (
                <ToolImage
                  key={index}
                  part={part.Image}
                  source={{ threadId, toolId: call.id, part: index }}
                  onOpen={setLightbox}
                />
              ) : null,
            )}
          </div>
        </TraceCollapsibleContent>
      ) : null}

      {lightbox ? (
        <ImageViewer
          open
          onOpenChange={(open) => (open ? undefined : setLightbox(null))}
          src={`data:${lightbox.mime};base64,${lightbox.data}`}
          alt="Screenshot"
        />
      ) : null}
    </TraceCollapsible>
  );
}, sameToolCard);

/** The toggle only names this call (`tool:<id>`), so a fresh closure for the same call is the same prop. */
function sameToolCard(prev: ToolCardProps, next: ToolCardProps): boolean {
  return prev.open === next.open && prev.cwd === next.cwd && prev.threadId === next.threadId
    && prev.readOnly === next.readOnly && prev.harness === next.harness && shallow(prev.call, next.call);
}
