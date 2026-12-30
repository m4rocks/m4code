import { X } from "lucide-react";
import { useState, type ReactNode } from "react";

import { LazyBoundary } from "@/components/LazyBoundary";
import { useNarrow } from "@/hooks/useMediaQuery";
import { useBackSteps } from "@/lib/backEntries";
import { lazyPart } from "@/lib/lazyPart";
import { cn } from "@/lib/utils";
import { lazyWarm } from "@/lib/warm";
import { IconButton } from "@/ui/button";

import { sameSplitPane, useShellLayout, type SplitPane } from "./layout";

// Heavy panes code-split out of the initial bundle and mount on first use.
const ArchitecturePane = lazyPart(() => import("@/architecture/ArchitecturePane").then((m) => m.default));
const EditorPane = lazyWarm(() => import("@/editor/EditorPane").then((m) => m.EditorPane));
const GithubView = lazyWarm(() => import("@/github/GithubView").then((m) => m.GithubView));
const SubagentPane = lazyWarm(() => import("@/subagent/SubagentPane").then((m) => m.SubagentPane));

/**
 * The shared outer shell for any pane rendered in the universal splitscreen slot (GitHub, subagents, future side
 * chats): flat editor-inspired surface, full height, with a crisp 36px header bar matching `EditorTabs`.
 */
export function SplitPaneFrame({
  header,
  children,
  className,
}: {
  header?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div data-split-pane className={cn("flex h-full min-h-0 flex-col overflow-hidden bg-card", className)}>
      {header}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">{children}</div>
    </div>
  );
}

/** Standard 36px header bar for a split pane, matching `EditorTabs`'s height and border. */
export function SplitPaneHeader({
  icon,
  title,
  subtitle,
  badge,
  actions,
  closeLabel = "Close pane",
}: {
  icon?: ReactNode;
  title: ReactNode;
  subtitle?: ReactNode;
  badge?: ReactNode;
  actions?: ReactNode;
  closeLabel?: string;
}) {
  return (
    <div className="@container flex min-h-9 shrink-0 items-center gap-2 bg-card-header px-2.5 py-1">
      {icon ? <span className="flex shrink-0 items-center text-muted-foreground">{icon}</span> : null}
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <span className="min-w-0 truncate text-sm font-medium text-foreground">{title}</span>
        {subtitle ? <span className="max-w-2/3 shrink-0 truncate text-xs text-subtle-foreground">{subtitle}</span> : null}
        {badge ? <span className="shrink-0">{badge}</span> : null}
      </div>
      {actions ? <div className="flex shrink-0 items-center gap-1">{actions}</div> : null}
      <IconButton
        label={closeLabel}
        onClick={() => useShellLayout.getState().closeSplit()}
        className="size-6 shrink-0 rounded-sm max-md:hidden"
      >
        <X aria-hidden className="size-3.5" />
      </IconButton>
    </div>
  );
}

/** Inspecting a child replaces its parent in the same pane. Back retraces those inspections on a phone. */
function useSubagentHistory(split: SplitPane | null) {
  const agent = useNarrow() && split?.kind === "subagent" ? split : null;
  const [trail, setTrail] = useState<SplitPane[]>([]);
  if (!agent && trail.length) setTrail([]);
  if (agent && !sameSplitPane(trail.at(-1) ?? null, agent)) {
    const parent = trail.findIndex((pane) => sameSplitPane(pane, agent));
    setTrail(parent < 0 ? [...trail, agent] : trail.slice(0, parent + 1));
  }
  useBackSteps(Math.max(0, trail.length - 1), () => {
    const parent = trail.at(-2);
    if (parent) useShellLayout.getState().openSplit(parent);
  });
}

/**
 * The universal splitscreen pane root. Renders whichever mode is active (`editor`, `github`, `subagent`, and future
 * modes like side chats) in one slot beside the conversation.
 *
 * The editor stays mounted once opened so Monaco buffers, tabs, and undo history survive switching to GitHub or a
 * subagent and coming back.
 */
export function SplitPaneRoot() {
  const split = useShellLayout((state) => state.split);
  useSubagentHistory(split);
  const editing = split?.kind === "editor";
  const [editorMounted, setEditorMounted] = useState(editing);
  if (editing && !editorMounted) setEditorMounted(true);

  return (
    <div className="relative h-full min-h-0 overflow-hidden rounded-[var(--panel-radius)] bg-card max-md:rounded-none">
      {editorMounted ? (
        <div inert={!editing} className={cn("h-full min-h-0", !editing && "hidden")}>
          <LazyBoundary>
            <EditorPane />
          </LazyBoundary>
        </div>
      ) : null}

      {/* Keyed, so a pane that did not load does not take the others with it. */}
      <LazyBoundary key={split?.kind ?? "none"}>
        {split?.kind === "architecture" ? <ArchitecturePane /> : null}
        {split?.kind === "github" ? <GithubView /> : null}
        {split?.kind === "subagent" ? (
          <SubagentPane
            key={`${split.threadId}:${split.toolCallId ?? ""}`}
            threadId={split.threadId}
            toolCallId={split.toolCallId ?? null}
          />
        ) : null}
      </LazyBoundary>
    </div>
  );
}
