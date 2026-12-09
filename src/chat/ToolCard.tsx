import {
  Brackets,
  CircleDotDashed,
  CircleX,
  Clock,
  FileText,
  Link as LinkIcon,
  LoaderCircle,
  Pencil,
  Search,
  Terminal,
  X,
} from "lucide-react";
import { useState } from "react";

import { cn } from "@/lib/utils";
import type { ToolCall } from "@/protocol/ToolCall";
import type { ToolContent } from "@/protocol/ToolContent";

import { openFile } from "./actions";
import { formatDuration } from "./status.logic";
import { CodeBlock, outputBlock } from "./CodeBlock";
import { DiffView } from "./DiffView";
import {
  hasToolDetails,
  labeledOutput,
  locationLabel,
  titleInCwd,
  toolTextContent,
} from "./timeline.logic";
import { TraceBadge, TraceChevron, TraceContent, TraceLeading, TraceLine, TraceTitle } from "./Trace";

/**
 * One tool call, the old app's `Tool` card: a kind icon (or spinner / failure cross), the title with the session's
 * own folder cut off, a Running/Failed/Ended badge, up to two location chips that open the file at that line, how
 * long it took, its exit code, and a chevron. What it carries — the command, stdout, stderr, a request/response, a
 * screenshot, a diff — opens under the rail, folded to six lines until Ctrl+O.
 */

function KindIcon({ kind, className }: { kind: string; className?: string }) {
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
      return <LinkIcon className={className} aria-hidden />;
    case "think":
      return <Clock className={className} aria-hidden />;
    default:
      return <Brackets className={className} aria-hidden />;
  }
}

function Leading({ call, open }: { call: ToolCall; open: boolean }) {
  if (call.status === "Running") {
    return <LoaderCircle className="size-3 animate-spin text-muted-foreground" aria-hidden />;
  }
  if (call.status === "Failed") {
    return <CircleX className="size-[12.5px] text-destructive" aria-hidden />;
  }
  if (call.status === "Pending") {
    return <CircleDotDashed className="size-[12.5px] text-subtle-foreground" aria-hidden />;
  }
  return (
    <KindIcon
      kind={call.kind}
      className={cn("size-[12.5px]", open ? "text-muted-foreground" : "text-subtle-foreground")}
    />
  );
}

function StatusBadge({ status }: { status: ToolCall["status"] }) {
  if (status === "Running") return <TraceBadge tone="busy">Running</TraceBadge>;
  if (status === "Failed") return <TraceBadge tone="failed">Failed</TraceBadge>;
  if (status === "Ended") return <TraceBadge tone="ended">Ended</TraceBadge>;
  return null;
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
      className="max-w-[240px] shrink-0 overflow-hidden text-ellipsis whitespace-nowrap rounded-[4px] border border-panel-border bg-card px-[5px] py-[1px] text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
    >
      {label}
    </button>
  );
}

/** A tool screenshot at its display size; clicking it opens the pane-sized lightbox the old app had. */
function ToolImage({ part, onOpen }: { part: { mime: string; data: string }; onOpen: () => void }) {
  if (!/^image\/(png|jpeg|webp)$/.test(part.mime)) return null;
  return (
    <button
      type="button"
      onClick={onOpen}
      className="w-[240px] max-w-full overflow-hidden rounded-[6px] border border-panel-border"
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
    <div
      role="dialog"
      aria-label="Screenshot"
      onClick={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/[0.82] p-10"
    >
      <div className="relative flex h-full w-full items-center justify-center overflow-hidden rounded-[10px] border border-panel-border bg-background p-[6px] shadow-lg">
        <img
          src={`data:${part.mime};base64,${part.data}`}
          alt=""
          className="max-h-full max-w-full object-contain"
        />
        <button
          type="button"
          aria-label="Close the screenshot"
          onClick={onClose}
          className="absolute top-4 right-4 flex size-8 items-center justify-center rounded-full border border-panel-border bg-card shadow-md hover:bg-accent"
        >
          <X className="size-4" aria-hidden />
        </button>
      </div>
    </div>
  );
}

export function ToolCard({
  call,
  open,
  full,
  cwd,
  onToggle,
  className,
}: {
  call: ToolCall;
  open: boolean;
  /** Ctrl+O: every line of every output. */
  full: boolean;
  cwd: string | null;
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

  return (
    <div className={cn("relative flex min-w-0 flex-col", className)}>
      <TraceLine
        collapsible={expandable}
        open={open}
        onToggle={onToggle}
        label={`${title}${expandable ? (open ? ", hide the details" : ", show the details") : ""}`}
      >
        <TraceLeading>
          <Leading call={call} open={open} />
        </TraceLeading>
        <TraceTitle
          className={cn(
            call.status === "Failed"
              ? "text-destructive"
              : call.status === "Running"
                ? "font-medium text-busy"
                : call.status === "Ended" || (call.status === "Done" && open)
                  ? "text-muted-foreground"
                  : "text-subtle-foreground",
          )}
        >
          {title}
        </TraceTitle>
        <StatusBadge status={call.status} />
        {locations.map(([path, line], index) => (
          <LocationChip
            key={`${path}:${line ?? ""}:${index}`}
            path={path}
            label={locationLabel(path, line, index === 0 ? (details?.end_line ?? null) : null, cwd)}
            onOpen={() => openFile(path)}
          />
        ))}
        {details?.elapsed_ms !== null && details?.elapsed_ms !== undefined ? (
          <span className="shrink-0 whitespace-nowrap text-subtle-foreground">
            {formatDuration(details.elapsed_ms)}
          </span>
        ) : null}
        {details?.exit_code !== null && details?.exit_code !== undefined ? (
          <span
            className={cn(
              "shrink-0 whitespace-nowrap",
              details.exit_code === 0 ? "text-success" : "text-destructive",
            )}
          >
            {`Exit ${details.exit_code}`}
          </span>
        ) : null}
        {expandable ? <TraceChevron open={open} /> : null}
      </TraceLine>

      {showContent ? (
        <TraceContent>
          <div className="flex flex-col gap-[6px] py-[4px]">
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
                <DiffView key={index} path={part.Diff.path} before={part.Diff.old} after={part.Diff.new} />
              ) : "Image" in part ? (
                <ToolImage
                  key={index}
                  part={part.Image}
                  onOpen={() => setLightbox({ mime: part.Image.mime, data: part.Image.data })}
                />
              ) : null,
            )}
          </div>
        </TraceContent>
      ) : null}

      {lightbox ? <Lightbox part={lightbox} onClose={() => setLightbox(null)} /> : null}
    </div>
  );
}
