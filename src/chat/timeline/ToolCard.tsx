import { Brackets, Clock, FileText, Globe, PanelRightOpen, Pencil, Search, Terminal } from "lucide-react";
import { Suspense, useState } from "react";

import { HarnessLogo } from "@/components/HarnessLogo";
import { ImageViewer } from "@/components/ImageViewer";
import { M4codeLogo } from "@/components/M4codeLogo";
import { cn } from "@/lib/utils";
import { lazyWarm } from "@/lib/warm";
import { useShellLayout } from "@/shell/layout";
import type { Harness } from "@/protocol/Harness";
import type { ToolCall } from "@/protocol/ToolCall";
import type { ToolContent } from "@/protocol/ToolContent";
import {
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "@/ui/trace";

import { openFile } from "../actions";
import { formatDuration } from "./status.logic";
import { CodeBlock, outputBlock } from "../markdown/CodeBlock";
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
 * under the trace's rail, folded to six lines until Ctrl+O.
 */

export function KindIcon({ kind, className }: { kind: string; className?: string }) {
  switch (kind) {
    case "execute":
      return <Terminal className={className} aria-hidden />;
    case "read":
      return <FileText className={className} aria-hidden />;
    case "edit":
    case "delete":
    case "move":
      return <Pencil className={className} aria-hidden />;
    case "search":
      return <Search className={className} aria-hidden />;
    case "fetch":
      return <Globe className={className} aria-hidden />;
    case "think":
      return <Clock className={className} aria-hidden />;
    default:
      return <Brackets className={className} aria-hidden />;
  }
}

export function ToolGlyph({ call, harness }: { call: ToolCall; harness?: Harness }) {
  if (harness !== undefined && isHarnessStartCall(call)) {
    return <HarnessLogo harness={harness} size={14} className="size-3.5" />;
  }
  if (isM4codeToolCall(call)) {
    return <M4codeLogo />;
  }
  return <KindIcon kind={call.kind} />;
}

/** A location chip: the path, its line range when the agent named one, and a click that opens the editor there. */
function LocationChip({
  label,
  path,
  onOpen,
}: {
  label: string;
  path: string;
  onOpen: () => void;
}) {
  return (
    <button
      type="button"
      title={`Open ${path}`}
      onClick={(event) => {
        event.stopPropagation();
        onOpen();
      }}
      className="h-6 max-w-[240px] shrink-0 overflow-hidden rounded-md px-1.5 font-mono text-[12.5px] text-ellipsis whitespace-nowrap text-subtle-foreground transition-colors hover:text-foreground"
    >
      {label}
    </button>
  );
}

// The diff renderer is the largest library the conversation uses; it loads once the app is idle, not with it.
const DiffView = lazyWarm(() => import("../markdown/DiffView").then((m) => m.DiffView));

/** A tool screenshot at its display size; clicking it opens the pane-sized lightbox the old app had. */
function ToolImage({ part, onOpen }: { part: { mime: string; data: string }; onOpen: () => void }) {
  if (!/^image\/(png|jpeg|webp)$/.test(part.mime)) return null;
  return (
    <button
      type="button"
      onClick={onOpen}
      className="w-[240px] max-w-full overflow-hidden rounded-[6px] bg-card"
    >
      <img
        src={`data:${part.mime};base64,${part.data}`}
        alt=""
        className="h-[140px] w-full object-contain"
      />
    </button>
  );
}

function Lightbox({ part, onClose }: { part: { mime: string; data: string }; onClose: () => void }) {
  return (
    <ImageViewer
      open
      onOpenChange={(open) => (open ? undefined : onClose())}
      src={`data:${part.mime};base64,${part.data}`}
      alt="Screenshot"
      className="flex h-[calc(100vh-80px)] max-w-[calc(100vw-80px)] items-center justify-center p-[6px] sm:max-w-[calc(100vw-80px)]"
      imageClassName="max-h-full max-w-full object-contain"
    />
  );
}

export function ToolCard({
  call,
  open,
  full,
  cwd,
  threadId,
  harness,
  onToggle,
  className,
}: {
  call: ToolCall;
  open: boolean;
  /** Ctrl+O: every line of every output. */
  full: boolean;
  cwd: string | null;
  threadId?: string;
  harness?: Harness;
  onToggle: () => void;
  className?: string;
}) {
  const [lightbox, setLightbox] = useState<{ mime: string; data: string } | null>(null);
  const details = call.details;
  const expandable = hasToolDetails(call);
  const title = titleInCwd(call, cwd);
  const locations = call.locations.slice(0, 2);
  const texts = toolTextContent(call);
  const outputs = labeledOutput(call);
  const showContent = open && expandable;

  const status = call.status === "Running" ? "running" : call.status === "Failed" ? "error" : call.status === "Pending" ? "pending" : undefined;
  const facts = [
    details?.elapsed_ms !== null && details?.elapsed_ms !== undefined ? formatDuration(details.elapsed_ms) : null,
    call.status === "Ended" ? "ended" : null,
  ].filter((fact): fact is string => fact !== null);
  const line = (
    <TraceLine status={status}>
      <TraceIcon>
        <ToolGlyph call={call} harness={harness} />
      </TraceIcon>
      <TraceTitle>{title}</TraceTitle>
      {facts.length > 0 ? <TraceDescription>{facts.join(" · ")}</TraceDescription> : null}
      {details?.exit_code !== null && details?.exit_code !== undefined ? (
        <TraceDescription className={details.exit_code === 0 ? "text-success/80" : "text-destructive"}>
          {`Exit ${details.exit_code}`}
        </TraceDescription>
      ) : null}
    </TraceLine>
  );
  const subagentTarget =
    call.child_thread_id
      ? { kind: "subagent" as const, threadId: call.child_thread_id }
      : call.subagent !== null && threadId !== undefined
        ? { kind: "subagent" as const, threadId, toolCallId: call.id }
        : null;
  const chips =
    locations.length > 0 || subagentTarget !== null ? (
      <span className="flex min-w-0 shrink-0 items-center gap-[4px]">
        {subagentTarget !== null ? (
          <button
            type="button"
            title="Inspect subagent in split pane"
            onClick={(event) => {
              event.stopPropagation();
              useShellLayout.getState().openSplit(subagentTarget);
            }}
            className="inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-md px-1.5 text-[12.5px] text-subtle-foreground transition-colors hover:text-foreground"
          >
            <PanelRightOpen className="size-[12px]" aria-hidden />
            Inspect
          </button>
        ) : null}
        {locations.map(([path, lineAt], index) => (
          <LocationChip
            key={`${path}:${lineAt ?? ""}:${index}`}
            path={path}
            label={locationLabel(path, lineAt, index === 0 ? (details?.end_line ?? null) : null, cwd)}
            onOpen={() => openFile(path)}
          />
        ))}
      </span>
    ) : null;

  return (
    <TraceCollapsible
      open={showContent}
      onOpenChange={() => {
        if (expandable) onToggle();
      }}
      className={cn("relative py-1", className)}
    >
      <div className="flex min-w-0 items-center gap-[8px]">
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
            {details?.command ? <CodeBlock lines={outputBlock(null, details.command, full).lines} /> : null}
            {outputs.map(([label, text]) => {
              const block = outputBlock(label, text, full);
              return <CodeBlock key={label} label={block.label} lines={block.lines} hidden={block.hidden} />;
            })}
            {texts.map((text, index) => {
              const block = outputBlock(null, text, full);
              return <CodeBlock key={index} lines={block.lines} hidden={block.hidden} />;
            })}
            {call.content.map((part: ToolContent, index) =>
              "Diff" in part ? (
                <Suspense key={index} fallback={null}>
                  <DiffView path={part.Diff.path} before={part.Diff.old} after={part.Diff.new} />
                </Suspense>
              ) : "Image" in part ? (
                <ToolImage
                  key={index}
                  part={part.Image}
                  onOpen={() => setLightbox({ mime: part.Image.mime, data: part.Image.data })}
                />
              ) : null,
            )}
          </div>
        </TraceCollapsibleContent>
      ) : null}

      {lightbox ? <Lightbox part={lightbox} onClose={() => setLightbox(null)} /> : null}
    </TraceCollapsible>
  );
}
