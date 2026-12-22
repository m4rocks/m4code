import { X } from "lucide-react";
import { lazy, Suspense, useState, type ReactNode } from "react";

import { cn } from "@/lib/utils";
import { lazyWarm } from "@/lib/warm";
import { Button } from "@/ui/button";

import { useShellLayout } from "./layout";

// Heavy panes code-split out of the initial bundle and mount on first use.
const ArchitecturePane = lazy(() => import("@/architecture/ArchitecturePane"));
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
    <div className={cn("flex h-full min-h-0 flex-col overflow-hidden bg-card", className)}>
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
  onClose,
  closeLabel = "Close pane",
}: {
  icon?: ReactNode;
  title: ReactNode;
  subtitle?: ReactNode;
  badge?: ReactNode;
  actions?: ReactNode;
  onClose?: () => void;
  closeLabel?: string;
}) {
  const close = onClose ?? (() => useShellLayout.getState().closeSplit());
  return (
    <div className="flex min-h-9 shrink-0 items-center gap-2 bg-card-header px-2.5 py-1">
      {icon ? <span className="flex shrink-0 items-center text-muted-foreground">{icon}</span> : null}
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <span className="min-w-0 truncate text-[13.5px] font-medium text-foreground">{title}</span>
        {subtitle ? <span className="min-w-0 truncate text-[12.5px] text-subtle-foreground">{subtitle}</span> : null}
        {badge ? <span className="shrink-0">{badge}</span> : null}
      </div>
      {actions ? <div className="flex shrink-0 items-center gap-1">{actions}</div> : null}
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        aria-label={closeLabel}
        title={closeLabel}
        onClick={close}
        className="size-6 shrink-0 rounded-[5px] max-md:hidden text-muted-foreground hover:text-foreground"
      >
        <X aria-hidden className="size-[14px]" />
      </Button>
    </div>
  );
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
  const editing = split?.kind === "editor";
  const [editorMounted, setEditorMounted] = useState(editing);
  if (editing && !editorMounted) setEditorMounted(true);

  return (
    <div className="relative h-full min-h-0 overflow-hidden rounded-[var(--panel-radius)] bg-card max-md:rounded-none">
      {editorMounted ? (
        <div inert={!editing} className={cn("h-full min-h-0", !editing && "hidden")}>
          <Suspense fallback={null}>
            <EditorPane />
          </Suspense>
        </div>
      ) : null}

      {split?.kind === "architecture" ? (
        <Suspense fallback={null}>
          <ArchitecturePane />
        </Suspense>
      ) : null}

      {split?.kind === "github" ? (
        <Suspense fallback={null}>
          <GithubView />
        </Suspense>
      ) : null}

      {split?.kind === "subagent" ? (
        <Suspense fallback={null}>
          <SubagentPane
            key={`${split.threadId}:${split.toolCallId ?? ""}`}
            threadId={split.threadId}
            toolCallId={split.toolCallId ?? null}
          />
        </Suspense>
      ) : null}
    </div>
  );
}
