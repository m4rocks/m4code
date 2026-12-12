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

const ACCORDION = "overflow-hidden duration-200 data-open:animate-accordion-down data-closed:animate-accordion-up";
const KIND_ICONS = {
  execute: Terminal,
  read: FileText,
  edit: Pencil,
  search: Search,
  fetch: Globe,
  think: Clock,
} as const;

const callTitle = (call: ToolCall, cwd: string | null) =>
  toolAction(call.kind) === "execute" && call.details?.command
    ? call.details.command.split(/\r?\n/)[0]
    : titleInCwd(call, cwd);

function LiveElapsed({ startedAt }: { startedAt: number | null }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (startedAt === null) return undefined;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [startedAt]);
  return startedAt === null ? null : <span>{formatDuration(Math.max(0, now - startedAt))}</span>;
}

function LiveDot() {
  return (
    <span className="relative flex size-2 shrink-0 items-center justify-center" aria-hidden>
      <span className="absolute inline-flex size-full animate-ping rounded-full bg-foreground/40 motion-reduce:hidden" />
      <span className="relative inline-flex size-1.5 rounded-full bg-foreground/80" />
    </span>
  );
}

function KindIcon({ kind, className }: { kind: string; className?: string }) {
  const action = toolAction(kind);
  const Icon = action in KIND_ICONS ? KIND_ICONS[action as keyof typeof KIND_ICONS] : Brackets;
  return <Icon className={cn("size-3.5 shrink-0", className)} aria-hidden />;
}

function DiffStat({ stats }: { stats: { added: number; removed: number } | null }) {
  if (!stats || (stats.added === 0 && stats.removed === 0)) return null;
  return (
    <span className="inline-flex shrink-0 items-center gap-1 font-mono text-[11.5px] tabular-nums">
      {stats.added > 0 && <span className="text-success">{`+${stats.added}`}</span>}
      {stats.removed > 0 && <span className="text-destructive">{`-${stats.removed}`}</span>}
    </span>
  );
}

function CommandTail({ lines, failed }: { lines: string[]; failed: boolean }) {
  if (lines.length === 0) return null;
  return (
    <div
      className={cn(
        "mt-1.5 overflow-hidden rounded-[6px] border bg-inset px-2.5 py-1.5 font-mono text-[12px] leading-relaxed",
        failed ? "border-destructive-subtle-border text-destructive-foreground/90" : "border-panel-border text-muted-foreground",
      )}
    >
      {lines.map((line, i) => (
        <div key={i} className="truncate whitespace-pre">{line}</div>
      ))}
    </div>
  );
}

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
  const failed = call.status === "Failed" || (details?.exit_code != null && details.exit_code !== 0);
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
      <KindIcon kind={call.kind} className={cn(action === "edit" && "text-foreground/80", failed && "text-destructive")} />
      <span
        className={cn(
          "min-w-0 truncate",
          action === "execute" && "font-mono text-[12.5px] text-foreground/90",
          action === "edit" && "text-foreground",
          running && "shimmer",
        )}
      >
        {callTitle(call, cwd)}
      </span>
      <DiffStat stats={stats} />
      <span className="ml-auto flex shrink-0 items-center gap-1.5 tabular-nums">
        {details?.exit_code != null && (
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
        )}
        {details?.elapsed_ms != null && !running && (
          <span className="text-[12px] text-subtle-foreground">{formatDuration(details.elapsed_ms)}</span>
        )}
        {call.status === "Ended" && <span className="text-[12px] text-subtle-foreground">ended</span>}
        {expandable && (
          <ChevronRight aria-hidden className={cn("size-3.5 text-subtle-foreground transition-transform", open && "rotate-90")} />
        )}
      </span>
    </div>
  );

  return (
    <Collapsible open={open && expandable} onOpenChange={() => expandable && onToggle()}>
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
        {(locations.length > 0 || (call.subagent !== null && threadId !== undefined)) && (
          <span className="flex shrink-0 items-center gap-1">
            {call.subagent !== null && threadId !== undefined && (
              <button
                type="button"
                title="Inspect subagent in split pane"
                onClick={(e) => {
                  e.stopPropagation();
                  useShellLayout.getState().openSplit({ kind: "subagent", threadId, toolCallId: call.id });
                }}
                className="inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-md border border-panel-border bg-card px-2 text-[12px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              >
                <PanelRightOpen className="size-[12px]" aria-hidden />
                Inspect
              </button>
            )}
            {locations.map(([path, lineAt], i) => (
              <button
                key={`${path}:${lineAt ?? ""}:${i}`}
                type="button"
                title={`Open ${path}`}
                onClick={(e) => {
                  e.stopPropagation();
                  openFile(path);
                }}
                className="h-6 max-w-[200px] shrink-0 cursor-pointer truncate rounded-md border border-panel-border bg-card px-2 font-mono text-[12px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              >
                {locationLabel(path, lineAt, i === 0 ? (details?.end_line ?? null) : null, cwd)}
              </button>
            ))}
          </span>
        )}
      </div>

      {expandable && (
        <CollapsibleContent className={ACCORDION}>
          <div className="mt-1 mb-1.5 ml-5 flex flex-col gap-2 pr-1">
            {details?.command && <CodeBlock lines={outputBlock(null, details.command, full).lines} />}
            {outputs.map(([label, text]) => {
              const block = outputBlock(label, text, full);
              return <CodeBlock key={label} label={block.label} lines={block.lines} hidden={block.hidden} />;
            })}
            {texts.map((text, i) => {
              const block = outputBlock(null, text, full);
              return <CodeBlock key={i} lines={block.lines} hidden={block.hidden} />;
            })}
            {call.content.map((part: ToolContent, i) =>
              "Diff" in part ? (
                <DiffView key={i} path={part.Diff.path} before={part.Diff.old} after={part.Diff.new} />
              ) : "Image" in part && /^image\/(png|jpeg|webp)$/.test(part.Image.mime) ? (
                <button
                  key={i}
                  type="button"
                  onClick={() => setLightbox({ mime: part.Image.mime, data: part.Image.data })}
                  className="w-[240px] max-w-full overflow-hidden rounded-[6px] border border-panel-border"
                >
                  <img
                    src={`data:${part.Image.mime};base64,${part.Image.data}`}
                    alt=""
                    className="h-[140px] w-full object-contain"
                  />
                </button>
              ) : null,
            )}
          </div>
        </CollapsibleContent>
      )}

      {lightbox && (
        <Dialog open onOpenChange={(o) => !o && setLightbox(null)}>
          <DialogContent className="flex h-[calc(100vh-80px)] max-w-[calc(100vw-80px)] items-center justify-center p-[6px] sm:max-w-[calc(100vw-80px)]">
            <DialogTitle className="sr-only">Screenshot</DialogTitle>
            <img src={`data:${lightbox.mime};base64,${lightbox.data}`} alt="" className="max-h-full max-w-full object-contain" />
          </DialogContent>
        </Dialog>
      )}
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
      {preview.length > 0 && <span className="min-w-0 flex-1 truncate text-subtle-foreground">{preview}</span>}
      {collapsible && (
        <ChevronRight
          aria-hidden
          className={cn("ml-auto size-3.5 shrink-0 text-subtle-foreground transition-transform", shown && "rotate-90")}
        />
      )}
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
      <CollapsibleContent className={ACCORDION}>
        <div className="mt-1 mb-1.5 ml-5 rounded-md border border-border/70 bg-inset px-3 py-2 pr-2">
          <ChatMarkdown text={text} className="text-[13px] text-muted-foreground" />
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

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
  const searches = steps.filter((s) => toolAction(s.call.kind) === "search").length;
  const fetches = steps.filter((s) => toolAction(s.call.kind) === "fetch").length;

  const summary = [
    reads.length > 0 && `Read ${reads.length} ${reads.length === 1 ? "file" : "files"}`,
    searches > 0 && `${searches} ${searches === 1 ? "search" : "searches"}`,
    fetches > 0 && `${fetches} ${fetches === 1 ? "fetch" : "fetches"}`,
  ]
    .filter(Boolean)
    .join(", ");

  const fileChips: { key: string; path: string; label: string }[] = [];
  const seen = new Set<string>();
  for (const step of reads) {
    const path = callPrimaryPath(step.call);
    if (path !== null && !seen.has(path)) {
      seen.add(path);
      fileChips.push({ key: step.key, path, label: shortFileName(path) });
    }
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
            <ChevronRight aria-hidden className={cn("size-3 text-subtle-foreground transition-transform", open && "rotate-90")} />
          </button>
        </CollapsibleTrigger>
        {!open && fileChips.length > 0 && (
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
            {fileChips.length > 3 && (
              <span className="text-[11.5px] text-subtle-foreground">{`+${fileChips.length - 3}`}</span>
            )}
          </div>
        )}
      </div>
      <CollapsibleContent className={ACCORDION}>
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
  const headlineText = (
    <span className={cn("truncate", live && "shimmer text-foreground/90 motion-reduce:shimmer-none")}>{headline}</span>
  );

  return (
    <Collapsible
      open={expanded && collapsible}
      onOpenChange={() => collapsible && onToggleBlock(block.foldKey)}
      data-turn={live ? "working" : "done"}
      aria-live={live ? "polite" : undefined}
      className="w-full min-w-0"
    >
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
                <LiveDot />
              ) : (
                <ChevronRight
                  aria-hidden
                  className={cn("size-3.5 shrink-0 text-subtle-foreground transition-transform", expanded && "rotate-90")}
                />
              )}
              {headlineText}
            </button>
          </CollapsibleTrigger>
        ) : (
          <span className="-ml-1 flex min-w-0 items-center gap-2 px-1.5 py-1 text-[13.5px] text-muted-foreground">
            {live && <LiveDot />}
            {headlineText}
          </span>
        )}

        {!live && !expanded && mutations.length > 0 && (
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            {mutations.slice(0, 6).map((step) => {
              const isEdit = toolAction(step.call.kind) === "edit";
              const label = mutationChipLabel(step.call, cwd);
              const failed = !isEdit && isFailedCommand(step);
              const tip = isEdit
                ? `Inspect diff for ${callPrimaryPath(step.call) ?? label}`
                : `Inspect output of ${step.call.details?.command ?? label}`;
              return (
                <Tooltip key={step.key}>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      onClick={() => onFocusStep(block.foldKey, stepExpandKey(step))}
                      className={cn(
                        "inline-flex h-6 cursor-pointer items-center gap-1.5 rounded-md border px-2 font-mono text-[12px] transition-colors",
                        failed
                          ? "border-destructive-subtle-border bg-destructive-subtle text-destructive hover:border-destructive/60"
                          : cn(
                              "border-panel-border bg-card hover:border-ring hover:bg-accent",
                              isEdit ? "text-foreground/90" : "text-muted-foreground hover:text-foreground",
                            ),
                      )}
                    >
                      {isEdit ? (
                        <Pencil className="size-3 shrink-0 text-subtle-foreground" aria-hidden />
                      ) : (
                        <Terminal className="size-3 shrink-0" aria-hidden />
                      )}
                      <span className="max-w-[160px] truncate">{label}</span>
                      {isEdit ? (
                        <DiffStat stats={diffStatsForCall(step.call)} />
                      ) : failed ? (
                        <X className="size-3 shrink-0 text-destructive" aria-hidden />
                      ) : (
                        <Check className="size-3 shrink-0 text-success" aria-hidden />
                      )}
                    </button>
                  </TooltipTrigger>
                  <TooltipContent>{tip}</TooltipContent>
                </Tooltip>
              );
            })}
            {mutations.length > 6 && (
              <button
                type="button"
                onClick={() => onToggleBlock(block.foldKey)}
                className="cursor-pointer rounded px-1.5 py-0.5 text-[12px] text-subtle-foreground hover:bg-row-hover hover:text-foreground"
              >
                {`+${mutations.length - 6} more`}
              </button>
            )}
          </div>
        )}

        <div className="ml-auto flex shrink-0 items-center gap-2 text-[12px] text-subtle-foreground tabular-nums">
          {live && tuckedCount > 0 && (
            <button
              type="button"
              onClick={() => onToggleBlock(block.foldKey)}
              className="cursor-pointer rounded px-1 py-0.5 transition-colors hover:bg-row-hover hover:text-foreground"
            >
              {expanded ? "Hide earlier" : `${steps.length} steps`}
            </button>
          )}
          {live ? (
            <LiveElapsed startedAt={block.startedAt} />
          ) : block.durationMs !== null ? (
            <span>{formatDuration(block.durationMs)}</span>
          ) : null}
          {live && onStop && (
            <button
              type="button"
              onClick={onStop}
              className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md border border-panel-border bg-card px-2 text-[12px] text-muted-foreground transition-colors hover:border-destructive/40 hover:bg-destructive-subtle hover:text-destructive focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              <Square className="size-2.5 fill-current" aria-hidden />
              Stop
            </button>
          )}
        </div>
      </div>

      {live && !expanded && rollingRows.length > 0 && (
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
              return (
                <div key={step.key} className="flex min-h-6 items-center gap-2 text-[13px] text-muted-foreground">
                  <Brain className="size-3.5 shrink-0 text-subtle-foreground" aria-hidden />
                  <span className={cn("min-w-0 truncate", streaming && "shimmer text-foreground/90")}>
                    {renderedPreview(step.text) || "Thinking…"}
                  </span>
                </div>
              );
            }
            const action = toolAction(step.call.kind);
            const tail = action === "execute" ? commandTailLines(step.call, 3) : [];
            return (
              <div key={step.key} className="min-w-0">
                <div className="flex min-h-6 items-center gap-2 text-[13px] text-muted-foreground">
                  <KindIcon kind={step.call.kind} className="text-subtle-foreground" />
                  <span
                    className={cn(
                      "min-w-0 truncate",
                      action === "execute" && "font-mono text-[12.5px]",
                      toolCallIsLive(step.call) && "shimmer text-foreground/90",
                    )}
                  >
                    {callTitle(step.call, cwd)}
                  </span>
                  <DiffStat stats={action === "edit" ? diffStatsForCall(step.call) : null} />
                </div>
                {tail.length > 0 && <CommandTail lines={tail} failed={isFailedCommand(step)} />}
              </div>
            );
          })}
        </div>
      )}

      {!live && !expanded && failedCommands.length > 0 && (
        <div className="mt-1 ml-[7px] flex flex-col gap-2 border-l border-destructive-subtle-border pl-3.5 pb-1">
          {failedCommands.map((cmd) => {
            const code = cmd.call.details?.exit_code;
            return (
              <div key={cmd.key} className="min-w-0">
                <button
                  type="button"
                  onClick={() => onFocusStep(block.foldKey, stepExpandKey(cmd))}
                  className="flex max-w-full min-w-0 cursor-pointer items-center gap-2 text-left text-[12.5px] text-destructive hover:underline"
                >
                  <Terminal className="size-3.5 shrink-0" aria-hidden />
                  <span className="truncate font-mono">{callTitle(cmd.call, cwd)}</span>
                  {code != null && (
                    <Badge
                      variant="outline"
                      className="h-4.5 rounded border-destructive-subtle-border bg-destructive-subtle px-1.5 font-mono text-[10.5px] text-destructive"
                    >
                      {`Exit ${code}`}
                    </Badge>
                  )}
                </button>
                <CommandTail lines={commandTailLines(cmd.call, 3)} failed />
              </div>
            );
          })}
        </div>
      )}

      {collapsible && (
        <CollapsibleContent className={ACCORDION}>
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
              const { step } = entry;
              if (step.kind === "commentary") {
                return (
                  <div key={step.key} className="px-1.5 py-1.5 text-[13.5px] leading-relaxed text-foreground/90">
                    <ChatMarkdown text={step.text} className="text-[13.5px]" />
                  </div>
                );
              }
              if (step.kind === "thought") {
                return (
                  <ExpandedThoughtRow
                    key={step.key}
                    text={step.text}
                    open={stepOpen(stepExpandKey(step))}
                    streaming={streaming && step.key === steps[steps.length - 1]?.key}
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
      )}
    </Collapsible>
  );
});
