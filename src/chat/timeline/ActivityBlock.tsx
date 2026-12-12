import {
  Brackets,
  Brain,
  Check,
  ChevronRight,
  Clock,
  FileText,
  Globe,
  PanelRightOpen,
  Pencil,
  Search,
  Square,
  Terminal,
  X,
} from "lucide-react";
import { memo, useEffect, useMemo, useState } from "react";

import { cn } from "@/lib/utils";
import type { ToolCall } from "@/protocol/ToolCall";
import type { ToolContent } from "@/protocol/ToolContent";
import { useShellLayout } from "@/shell/layout";
import { Badge } from "@/ui/badge";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/ui/collapsible";
import { Dialog, DialogContent, DialogTitle } from "@/ui/dialog";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/ui/tooltip";

import { openFile } from "../actions";
import { ChatMarkdown } from "../markdown/ChatMarkdown";
import { CodeBlock, outputBlock } from "../markdown/CodeBlock";
import { DiffView } from "../markdown/DiffView";
import { renderedPreview } from "../markdown/markdown.logic";
import {
  callPrimaryPath,
  commandTailLines,
  diffStatsForCall,
  groupExpandedSteps,
  isFailedCommand,
  isMutationStep,
  liveHeadline,
  mutationChipLabel,
  rollingLiveSteps,
  settledHeadline,
  shortFileName,
  stepExpandKey,
} from "./activity.logic";
import type { ActivityBlockData, ActivityStep } from "./fold.logic";
import { formatDuration } from "./status.logic";
import {
  hasToolDetails,
  labeledOutput,
  locationLabel,
  titleInCwd,
  toolAction,
  toolCallIsLive,
  toolTextContent,
} from "./timeline.logic";

/** Seconds since `startedAt`, ticking once a second while the block is live. */
function useElapsed(startedAt: number | null, live: boolean): number | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!live || startedAt === null) return undefined;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [live, startedAt]);
  return startedAt === null ? null : Math.max(0, now - startedAt);
}

function LiveElapsed({ startedAt }: { startedAt: number | null }) {
  const elapsed = useElapsed(startedAt, true);
  if (elapsed === null) return null;
  return <span>{formatDuration(elapsed)}</span>;
}

function KindIcon({ kind, className }: { kind: string; className?: string }) {
  switch (toolAction(kind)) {
    case "execute":
      return <Terminal className={cn("size-3.5 shrink-0", className)} aria-hidden />;
    case "read":
      return <FileText className={cn("size-3.5 shrink-0", className)} aria-hidden />;
    case "edit":
      return <Pencil className={cn("size-3.5 shrink-0", className)} aria-hidden />;
    case "search":
      return <Search className={cn("size-3.5 shrink-0", className)} aria-hidden />;
    case "fetch":
      return <Globe className={cn("size-3.5 shrink-0", className)} aria-hidden />;
    case "think":
      return <Clock className={cn("size-3.5 shrink-0", className)} aria-hidden />;
    default:
      return <Brackets className={cn("size-3.5 shrink-0", className)} aria-hidden />;
  }
}

function DiffStat({ stats }: { stats: { added: number; removed: number } | null }) {
  if (stats === null || (stats.added === 0 && stats.removed === 0)) return null;
  return (
    <span className="inline-flex shrink-0 items-center gap-1 font-mono text-[11.5px] tabular-nums">
      {stats.added > 0 ? <span className="text-success">{`+${stats.added}`}</span> : null}
      {stats.removed > 0 ? <span className="text-destructive">{`-${stats.removed}`}</span> : null}
    </span>
  );
}

function CommandTail({ lines, failed }: { lines: string[]; failed: boolean }) {
  if (lines.length === 0) return null;
  return (
    <div
      className={cn(
        "mt-1.5 overflow-hidden rounded-[6px] border bg-inset px-2.5 py-1.5 font-mono text-[12px] leading-relaxed",
        failed
          ? "border-destructive-subtle-border text-destructive-foreground/90"
          : "border-panel-border text-muted-foreground",
      )}
    >
      {lines.map((line, index) => (
        <div key={index} className="truncate whitespace-pre">
          {line}
        </div>
      ))}
    </div>
  );
}

function ToolImage({ part, onOpen }: { part: { mime: string; data: string }; onOpen: () => void }) {
  if (!/^image\/(png|jpeg|webp)$/.test(part.mime)) return null;
  return (
    <button
      type="button"
      onClick={onOpen}
      className="w-[240px] max-w-full overflow-hidden rounded-[6px] border border-panel-border"
    >
      <img src={`data:${part.mime};base64,${part.data}`} alt="" className="h-[140px] w-full object-contain" />
    </button>
  );
}

function Lightbox({ part, onClose }: { part: { mime: string; data: string }; onClose: () => void }) {
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent className="flex h-[calc(100vh-80px)] max-w-[calc(100vw-80px)] items-center justify-center p-[6px] sm:max-w-[calc(100vw-80px)]">
        <DialogTitle className="sr-only">Screenshot</DialogTitle>
        <img src={`data:${part.mime};base64,${part.data}`} alt="" className="max-h-full max-w-full object-contain" />
      </DialogContent>
    </Dialog>
  );
}

/** One tool call inside the expanded flat list (1 click from receipt, no RunRow layer). */
function ExpandedToolRow({
  call,
  open,
  full,
  cwd,
  threadId,
  onToggle,
}: {
  call: ToolCall;
  open: boolean;
  full: boolean;
  cwd: string | null;
  threadId?: string;
  onToggle: () => void;
}) {
  const [lightbox, setLightbox] = useState<{ mime: string; data: string } | null>(null);
  const expandable = hasToolDetails(call);
  const title = titleInCwd(call, cwd);
  const action = toolAction(call.kind);
  const details = call.details;
  const stats = useMemo(() => (action === "edit" ? diffStatsForCall(call) : null), [action, call]);
  const running = toolCallIsLive(call);
  const failed = call.status === "Failed" || (details?.exit_code !== null && details?.exit_code !== undefined && details.exit_code !== 0);
  const locations = call.locations.slice(0, 2);
  const outputs = open && expandable ? labeledOutput(call) : [];
  const texts = open && expandable ? toolTextContent(call) : [];

  const rowBody = (
    <div
      className={cn(
        "flex min-h-7 w-full min-w-0 items-center gap-2 rounded-md px-1.5 text-[13.5px] transition-colors",
        expandable && "cursor-pointer hover:bg-row-hover",
        failed ? "text-destructive" : "text-muted-foreground",
      )}
    >
      <KindIcon
        kind={call.kind}
        className={cn(action === "edit" && "text-foreground/80", failed && "text-destructive")}
      />
      <span
        className={cn(
          "min-w-0 truncate",
          action === "execute" && "font-mono text-[12.5px] text-foreground/90",
          action === "edit" && "text-foreground",
          running && "shimmer",
        )}
      >
        {action === "execute" && details?.command ? details.command.split(/\r?\n/)[0] : title}
      </span>

      <DiffStat stats={stats} />

      <span className="ml-auto flex shrink-0 items-center gap-1.5 tabular-nums">
        {details?.exit_code !== null && details?.exit_code !== undefined ? (
          <Badge
            variant="outline"
            className={cn(
              "h-5 rounded-md px-1.5 font-mono text-[11px] font-normal",
              details.exit_code === 0
                ? "border-success/30 bg-success-subtle text-success"
                : "border-destructive-subtle-border bg-destructive-subtle text-destructive",
            )}
          >
            {`Exit ${details.exit_code}`}
          </Badge>
        ) : null}
        {details?.elapsed_ms !== null && details?.elapsed_ms !== undefined && !running ? (
          <span className="text-[12px] text-subtle-foreground">{formatDuration(details.elapsed_ms)}</span>
        ) : null}
        {call.status === "Ended" ? <span className="text-[12px] text-subtle-foreground">ended</span> : null}
        {expandable ? (
          <ChevronRight
            aria-hidden
            className={cn("size-3.5 text-subtle-foreground transition-transform", open && "rotate-90")}
          />
        ) : null}
      </span>
    </div>
  );

  const sideChips =
    locations.length > 0 || (call.subagent !== null && threadId !== undefined) ? (
      <span className="flex shrink-0 items-center gap-1">
        {call.subagent !== null && threadId !== undefined ? (
          <button
            type="button"
            title="Inspect subagent in split pane"
            onClick={(event) => {
              event.stopPropagation();
              useShellLayout.getState().openSplit({ kind: "subagent", threadId, toolCallId: call.id });
            }}
            className="inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-md border border-panel-border bg-card px-2 text-[12px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            <PanelRightOpen className="size-[12px]" aria-hidden />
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
              openFile(path);
            }}
            className="h-6 max-w-[200px] shrink-0 cursor-pointer truncate rounded-md border border-panel-border bg-card px-2 font-mono text-[12px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            {locationLabel(path, lineAt, index === 0 ? (details?.end_line ?? null) : null, cwd)}
          </button>
        ))}
      </span>
    ) : null;

  return (
    <Collapsible
      open={open && expandable}
      onOpenChange={() => {
        if (expandable) onToggle();
      }}
    >
      <div className="flex min-w-0 items-center gap-1.5">
        {expandable ? (
          <CollapsibleTrigger asChild>
            <button
              type="button"
              aria-label={`${title}${open ? ", hide details" : ", show details"}`}
              className="min-w-0 flex-1 rounded-md text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              {rowBody}
            </button>
          </CollapsibleTrigger>
        ) : (
          <div className="min-w-0 flex-1">{rowBody}</div>
        )}
        {sideChips}
      </div>

      {expandable ? (
        <CollapsibleContent className="overflow-hidden duration-200 data-open:animate-accordion-down data-closed:animate-accordion-up">
          <div className="mt-1 mb-1.5 ml-5 flex flex-col gap-2 pr-1">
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
        </CollapsibleContent>
      ) : null}

      {lightbox ? <Lightbox part={lightbox} onClose={() => setLightbox(null)} /> : null}
    </Collapsible>
  );
}

function ExpandedThoughtRow({
  text,
  open,
  streaming,
  onToggle,
}: {
  text: string;
  open: boolean;
  streaming: boolean;
  onToggle: () => void;
}) {
  const collapsible = text.trim().length > 0;
  const shown = open || streaming;
  const preview = shown ? "" : renderedPreview(text);

  const line = (
    <div className="flex min-h-7 w-full min-w-0 items-center gap-2 rounded-md px-1.5 text-[13px] text-muted-foreground transition-colors hover:bg-row-hover">
      <Brain className="size-3.5 shrink-0 text-subtle-foreground" aria-hidden />
      <span className={cn("shrink-0", streaming && "shimmer text-foreground/90")}>
        {streaming ? "Thinking" : "Thought"}
      </span>
      {preview.length > 0 ? <span className="min-w-0 flex-1 truncate text-subtle-foreground">{preview}</span> : null}
      {collapsible ? (
        <ChevronRight
          aria-hidden
          className={cn("ml-auto size-3.5 shrink-0 text-subtle-foreground transition-transform", shown && "rotate-90")}
        />
      ) : null}
    </div>
  );

  if (!collapsible) return line;
  return (
    <Collapsible open={shown} onOpenChange={onToggle}>
      <CollapsibleTrigger asChild>
        <button
          type="button"
          aria-label={shown ? "Hide thought" : "Show thought"}
          className="w-full cursor-pointer rounded-md text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          {line}
        </button>
      </CollapsibleTrigger>
      <CollapsibleContent className="overflow-hidden duration-200 data-open:animate-accordion-down data-closed:animate-accordion-up">
        <div className="mt-1 mb-1.5 ml-5 rounded-md border border-border/70 bg-inset px-3 py-2 pr-2">
          <ChatMarkdown text={text} className="text-[13px] text-muted-foreground" />
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

/** Consecutive reads, searches, and fetches merged into one quiet row inside the expanded list. */
function ExplorationGroupRow({
  steps,
  cwd,
  full,
  threadId,
  stepOpen,
  onToggleStep,
}: {
  steps: Extract<ActivityStep, { kind: "tool" }>[];
  cwd: string | null;
  full: boolean;
  threadId?: string;
  stepOpen: (step: ActivityStep) => boolean;
  onToggleStep: (step: ActivityStep) => void;
}) {
  const [open, setOpen] = useState(false);
  const reads = steps.filter((s) => toolAction(s.call.kind) === "read");
  const searches = steps.filter((s) => toolAction(s.call.kind) === "search");
  const fetches = steps.filter((s) => toolAction(s.call.kind) === "fetch");

  const parts: string[] = [];
  if (reads.length > 0) parts.push(`Read ${reads.length} ${reads.length === 1 ? "file" : "files"}`);
  if (searches.length > 0) parts.push(`${searches.length} ${searches.length === 1 ? "search" : "searches"}`);
  if (fetches.length > 0) parts.push(`${fetches.length} ${fetches.length === 1 ? "fetch" : "fetches"}`);
  const summary = parts.join(", ");

  // Up to 3 deduplicated file chips for quick jump without expanding.
  const fileChips: { key: string; path: string; label: string }[] = [];
  const seen = new Set<string>();
  for (const step of reads) {
    const path = callPrimaryPath(step.call);
    if (path === null || seen.has(path)) continue;
    seen.add(path);
    fileChips.push({ key: step.key, path, label: shortFileName(path) });
  }

  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <div className="flex min-h-7 items-center gap-2 rounded-md px-1.5 text-[13px] text-muted-foreground">
        <CollapsibleTrigger asChild>
          <button
            type="button"
            className="flex min-w-0 shrink-0 cursor-pointer items-center gap-1.5 rounded-md py-0.5 text-left transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            <FileText className="size-3.5 shrink-0 text-subtle-foreground" aria-hidden />
            <span>{summary}</span>
            <ChevronRight
              aria-hidden
              className={cn("size-3 text-subtle-foreground transition-transform", open && "rotate-90")}
            />
          </button>
        </CollapsibleTrigger>
        {!open && fileChips.length > 0 ? (
          <div className="flex min-w-0 flex-wrap items-center gap-1 overflow-hidden">
            {fileChips.slice(0, 3).map((chip) => (
              <Tooltip key={chip.key}>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    onClick={() => openFile(chip.path)}
                    className="max-w-[160px] cursor-pointer truncate rounded border border-panel-border bg-card px-1.5 py-0.5 font-mono text-[11.5px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                  >
                    {chip.label}
                  </button>
                </TooltipTrigger>
                <TooltipContent>{chip.path}</TooltipContent>
              </Tooltip>
            ))}
            {fileChips.length > 3 ? (
              <span className="text-[11.5px] text-subtle-foreground">{`+${fileChips.length - 3}`}</span>
            ) : null}
          </div>
        ) : null}
      </div>
      <CollapsibleContent className="overflow-hidden duration-200 data-open:animate-accordion-down data-closed:animate-accordion-up">
        <div className="mt-1 mb-1 ml-5 flex flex-col gap-0.5 border-l border-border/70 pl-2.5">
          {steps.map((step) => (
            <ExpandedToolRow
              key={step.key}
              call={step.call}
              open={stepOpen(step)}
              full={full}
              cwd={cwd}
              threadId={threadId}
              onToggle={() => onToggleStep(step)}
            />
          ))}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

export interface ActivityBlockProps {
  block: ActivityBlockData;
  cwd: string | null;
  threadId?: string;
  full: boolean;
  stepOpen: (key: string) => boolean;
  onToggleBlock: (foldKey: string) => void;
  onToggleStep: (stepKey: string) => void;
  onFocusStep: (foldKey: string, stepKey: string) => void;
  onStop?: () => void;
}

export const ActivityBlock = memo(function ActivityBlock({
  block,
  cwd,
  threadId,
  full,
  stepOpen,
  onToggleBlock,
  onToggleStep,
  onFocusStep,
  onStop,
}: ActivityBlockProps) {
  const { steps, live, expanded, stopped, streaming } = block;
  const collapsible = steps.length > 0;

  const mutations = useMemo(() => steps.filter(isMutationStep), [steps]);
  const failedCommands = useMemo(() => steps.filter(isFailedCommand), [steps]);
  const hasFailure = failedCommands.length > 0 || steps.some((s) => s.kind === "tool" && s.call.status === "Failed");
  const rollingRows = useMemo(() => (live ? rollingLiveSteps(steps) : []), [live, steps]);
  const grouped = useMemo(() => (expanded ? groupExpandedSteps(steps) : []), [expanded, steps]);
  const tuckedCount = Math.max(0, steps.length - rollingRows.length);

  const headline = live ? liveHeadline(steps, cwd, streaming) : settledHeadline(steps, stopped);

  return (
    <Collapsible
      open={expanded && collapsible}
      onOpenChange={() => {
        if (collapsible) onToggleBlock(block.foldKey);
      }}
      data-turn={live ? "working" : "done"}
      aria-live={live ? "polite" : undefined}
      className="w-full min-w-0"
    >
      {/* Header / Receipt row — exact same height & alignment as StartingRow */}
      <div className="flex min-h-8 flex-wrap items-center gap-x-2 gap-y-1.5 py-1">
        {collapsible ? (
          <CollapsibleTrigger asChild>
            <button
              type="button"
              className={cn(
                "group/act -ml-1 flex min-w-0 cursor-pointer items-center gap-2 rounded-md px-1.5 py-1 text-left text-[13.5px] transition-colors",
                "hover:bg-row-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                hasFailure && !live ? "text-destructive" : "text-muted-foreground hover:text-foreground",
              )}
            >
              {live ? (
                <span className="relative flex size-2 shrink-0 items-center justify-center" aria-hidden>
                  <span className="absolute inline-flex size-full animate-ping rounded-full bg-foreground/40 motion-reduce:hidden" />
                  <span className="relative inline-flex size-1.5 rounded-full bg-foreground/80" />
                </span>
              ) : (
                <ChevronRight
                  aria-hidden
                  className={cn(
                    "size-3.5 shrink-0 text-subtle-foreground transition-transform",
                    expanded && "rotate-90",
                  )}
                />
              )}
              <span className={cn("truncate", live && "shimmer text-foreground/90 motion-reduce:shimmer-none")}>
                {headline}
              </span>
            </button>
          </CollapsibleTrigger>
        ) : (
          <span className="-ml-1 flex min-w-0 items-center gap-2 px-1.5 py-1 text-[13.5px] text-muted-foreground">
            {live ? (
              <span className="relative flex size-2 shrink-0 items-center justify-center" aria-hidden>
                <span className="absolute inline-flex size-full animate-ping rounded-full bg-foreground/40 motion-reduce:hidden" />
                <span className="relative inline-flex size-1.5 rounded-full bg-foreground/80" />
              </span>
            ) : null}
            <span className={cn("truncate", live && "shimmer text-foreground/90 motion-reduce:shimmer-none")}>
              {headline}
            </span>
          </span>
        )}

        {/* Direct action chips on the settled receipt (edits + commands, capped for calm density) */}
        {!live && !expanded && mutations.length > 0 ? (
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            {mutations.slice(0, 6).map((step) => {
              const action = toolAction(step.call.kind);
              const label = mutationChipLabel(step.call, cwd);
              const key = stepExpandKey(step);
              if (action === "edit") {
                const stats = diffStatsForCall(step.call);
                const fullPath = callPrimaryPath(step.call) ?? label;
                return (
                  <Tooltip key={step.key}>
                    <TooltipTrigger asChild>
                      <button
                        type="button"
                        onClick={() => onFocusStep(block.foldKey, key)}
                        className="inline-flex h-6 cursor-pointer items-center gap-1.5 rounded-md border border-panel-border bg-card px-2 font-mono text-[12px] text-foreground/90 transition-colors hover:border-ring hover:bg-accent"
                      >
                        <Pencil className="size-3 shrink-0 text-subtle-foreground" aria-hidden />
                        <span className="max-w-[160px] truncate">{label}</span>
                        <DiffStat stats={stats} />
                      </button>
                    </TooltipTrigger>
                    <TooltipContent>{`Inspect diff for ${fullPath}`}</TooltipContent>
                  </Tooltip>
                );
              }
              const failed = isFailedCommand(step);
              return (
                <Tooltip key={step.key}>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      onClick={() => onFocusStep(block.foldKey, key)}
                      className={cn(
                        "inline-flex h-6 cursor-pointer items-center gap-1.5 rounded-md border px-2 font-mono text-[12px] transition-colors",
                        failed
                          ? "border-destructive-subtle-border bg-destructive-subtle text-destructive hover:border-destructive/60"
                          : "border-panel-border bg-card text-muted-foreground hover:border-ring hover:bg-accent hover:text-foreground",
                      )}
                    >
                      <Terminal className="size-3 shrink-0" aria-hidden />
                      <span className="max-w-[160px] truncate">{label}</span>
                      {failed ? (
                        <X className="size-3 shrink-0 text-destructive" aria-hidden />
                      ) : (
                        <Check className="size-3 shrink-0 text-success" aria-hidden />
                      )}
                    </button>
                  </TooltipTrigger>
                  <TooltipContent>{`Inspect output of ${step.call.details?.command ?? label}`}</TooltipContent>
                </Tooltip>
              );
            })}
            {mutations.length > 6 ? (
              <button
                type="button"
                onClick={() => onToggleBlock(block.foldKey)}
                className="cursor-pointer rounded px-1.5 py-0.5 text-[12px] text-subtle-foreground hover:bg-row-hover hover:text-foreground"
              >
                {`+${mutations.length - 6} more`}
              </button>
            ) : null}
          </div>
        ) : null}

        {/* Right-aligned quiet metadata */}
        <div className="ml-auto flex shrink-0 items-center gap-2 text-[12px] text-subtle-foreground tabular-nums">
          {live && tuckedCount > 0 ? (
            <button
              type="button"
              onClick={() => onToggleBlock(block.foldKey)}
              className="cursor-pointer rounded px-1 py-0.5 transition-colors hover:bg-row-hover hover:text-foreground"
            >
              {expanded ? "Hide earlier" : `${steps.length} steps`}
            </button>
          ) : null}
          {live ? (
            <LiveElapsed startedAt={block.startedAt} />
          ) : block.durationMs !== null ? (
            <span>{formatDuration(block.durationMs)}</span>
          ) : null}
          {live && onStop ? (
            <button
              type="button"
              onClick={onStop}
              className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md border border-panel-border bg-card px-2 text-[12px] text-muted-foreground transition-colors hover:border-destructive/40 hover:bg-destructive-subtle hover:text-destructive focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              <Square className="size-2.5 fill-current" aria-hidden />
              Stop
            </button>
          ) : null}
        </div>
      </div>

      {/* Rolling live window (only when live & not manually expanded) */}
      {live && !expanded && rollingRows.length > 0 ? (
        <div className="mt-0.5 ml-[7px] flex flex-col gap-1 border-l border-border pl-3.5 pb-1">
          {rollingRows.map((step) => {
            if (step.kind === "commentary") {
              return (
                <div key={step.key} className="py-0.5 text-[13.5px] leading-relaxed text-foreground/90">
                  <ChatMarkdown text={step.text} className="text-[13.5px]" />
                </div>
              );
            }
            if (step.kind === "thought") {
              const preview = renderedPreview(step.text);
              return (
                <div key={step.key} className="flex min-h-6 items-center gap-2 text-[13px] text-muted-foreground">
                  <Brain className="size-3.5 shrink-0 text-subtle-foreground" aria-hidden />
                  <span className={cn("min-w-0 truncate", streaming && "shimmer text-foreground/90")}>
                    {preview || "Thinking…"}
                  </span>
                </div>
              );
            }
            const running = toolCallIsLive(step.call);
            const action = toolAction(step.call.kind);
            const stats = action === "edit" ? diffStatsForCall(step.call) : null;
            const tail = action === "execute" ? commandTailLines(step.call, 3) : [];
            const title =
              action === "execute" && step.call.details?.command
                ? step.call.details.command.split(/\r?\n/)[0]
                : titleInCwd(step.call, cwd);
            return (
              <div key={step.key} className="min-w-0">
                <div className="flex min-h-6 items-center gap-2 text-[13px] text-muted-foreground">
                  <KindIcon kind={step.call.kind} className="text-subtle-foreground" />
                  <span
                    className={cn(
                      "min-w-0 truncate",
                      action === "execute" && "font-mono text-[12.5px]",
                      running && "shimmer text-foreground/90",
                    )}
                  >
                    {title}
                  </span>
                  <DiffStat stats={stats} />
                </div>
                {tail.length > 0 ? <CommandTail lines={tail} failed={isFailedCommand(step)} /> : null}
              </div>
            );
          })}
        </div>
      ) : null}

      {/* Failed command auto-peek when settled & collapsed */}
      {!live && !expanded && failedCommands.length > 0 ? (
        <div className="mt-1 ml-[7px] flex flex-col gap-2 border-l border-destructive-subtle-border pl-3.5 pb-1">
          {failedCommands.map((cmd) => {
            const tail = commandTailLines(cmd.call, 3);
            const code = cmd.call.details?.exit_code;
            const label = cmd.call.details?.command?.split(/\r?\n/)[0] ?? titleInCwd(cmd.call, cwd);
            return (
              <div key={cmd.key} className="min-w-0">
                <button
                  type="button"
                  onClick={() => onFocusStep(block.foldKey, stepExpandKey(cmd))}
                  className="flex min-w-0 cursor-pointer items-center gap-2 text-left text-[12.5px] text-destructive hover:underline"
                >
                  <Terminal className="size-3.5 shrink-0" aria-hidden />
                  <span className="truncate font-mono">{label}</span>
                  {code !== null && code !== undefined ? (
                    <Badge
                      variant="outline"
                      className="h-4.5 rounded border-destructive-subtle-border bg-destructive-subtle px-1.5 font-mono text-[10.5px] text-destructive"
                    >
                      {`Exit ${code}`}
                    </Badge>
                  ) : null}
                </button>
                <CommandTail lines={tail} failed />
              </div>
            );
          })}
        </div>
      ) : null}

      {/* Expanded flat step list (1 click from receipt, no RunRow layer) */}
      {collapsible ? (
        <CollapsibleContent className="overflow-hidden duration-200 data-open:animate-accordion-down data-closed:animate-accordion-up">
          <div className="mt-1 ml-[7px] flex flex-col gap-0.5 border-l border-border pl-3 pb-1.5">
            {grouped.map((entry) => {
              if (entry.kind === "exploration") {
                return (
                  <ExplorationGroupRow
                    key={entry.key}
                    steps={entry.steps}
                    cwd={cwd}
                    full={full}
                    threadId={threadId}
                    stepOpen={(s) => stepOpen(stepExpandKey(s))}
                    onToggleStep={(s) => onToggleStep(stepExpandKey(s))}
                  />
                );
              }
              const step = entry.step;
              if (step.kind === "commentary") {
                return (
                  <div key={step.key} className="px-1.5 py-1.5 text-[13.5px] leading-relaxed text-foreground/90">
                    <ChatMarkdown text={step.text} className="text-[13.5px]" />
                  </div>
                );
              }
              if (step.kind === "thought") {
                const isLast = step.key === steps[steps.length - 1]?.key;
                return (
                  <ExpandedThoughtRow
                    key={step.key}
                    text={step.text}
                    open={stepOpen(stepExpandKey(step))}
                    streaming={streaming && isLast}
                    onToggle={() => onToggleStep(stepExpandKey(step))}
                  />
                );
              }
              return (
                <ExpandedToolRow
                  key={step.key}
                  call={step.call}
                  open={stepOpen(stepExpandKey(step))}
                  full={full}
                  cwd={cwd}
                  threadId={threadId}
                  onToggle={() => onToggleStep(stepExpandKey(step))}
                />
              );
            })}
          </div>
        </CollapsibleContent>
      ) : null}
    </Collapsible>
  );
});
