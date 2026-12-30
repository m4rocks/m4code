import { PanelLeft, X } from "lucide-react";

import { LazyBoundary } from "@/components/LazyBoundary";
import { useNarrow } from "@/hooks/useMediaQuery";
import { lazyPart } from "@/lib/lazyPart";
import { cn } from "@/lib/utils";
import { useAppStore } from "@/runtime/store";
import { useSelection } from "@/runtime/selection";
import { resolveNewSessionTarget, useNewSessionTarget } from "@/sessions/newSession";
import { useShellLayout } from "@/shell/layout";
import { IconButton } from "@/ui/button";

import { ImageTab } from "./tabs/ImageTab";
import { MobileFileView } from "./tabs/MobileFileView";
import { EditorEmptyState } from "./EditorEmptyState";
import { EditorTabs } from "./EditorTabs";
import { FileTree } from "./FileTree";
import { QuickOpen } from "./QuickOpen";
import { isImagePath, tabKey } from "./editor.logic";
import "./editorCommands";
import { useEditor } from "./editorStore";

/** Monaco is several megabytes of editor; it loads on the first file, not with the conversation. */
const FileTab = lazyPart(() => import("./tabs/FileTab").then((module) => module.FileTab));
const DiffTab = lazyPart(() => import("./tabs/DiffTab").then((module) => module.DiffTab));

/**
 * The editor pane: the project's files on the left, and a strip of tabs over a Monaco file, a diff review, or the
 * changes one turn made. `editorCommands` is imported for its side effect, so the pane's commands exist even while
 * the pane itself is closed.
 */
export function EditorPane() {
  const narrow = useNarrow();
  const tabs = useEditor((store) => store.tabs);
  const active = useEditor((store) => store.active);
  const treeShown = useEditor((store) => store.tree);
  const threadId = useSelection((state) => state.threadId);
  const activeHostId = useAppStore((state) => state.activeSessionHostId);
  const targetProjectId = useNewSessionTarget((state) => state.projectId);
  const targetHostId = useNewSessionTarget((state) => state.hostId);

  // The session's folder is where the file search runs; without a session, the new session's selected project stands in.
  // Returning a primitive string keeps a hidden EditorPane from re-rendering on background thread/environment updates.
  const root = useAppStore((state) => {
    const cwd = threadId === null ? undefined : state.threads[threadId]?.cwd;
    if (cwd) return cwd;
    return (
      resolveNewSessionTarget({
        environments: state.environments,
        primaryHostId: state.primaryHostId,
        allProjects: state.projects,
        allThreads: state.threads,
        preferredHostId: targetHostId,
        preferredProjectId: targetProjectId,
      }).cwd ??
      state.projects[0]?.path ??
      null
    );
  });
  const tab = tabs[active] ?? tabs[tabs.length - 1];

  // A review takes the pane's whole width: its own files are what there is to pick from. So does a file on a
  // phone, where the pane renders the read-only mobile viewer and the tree would leave no room for the text.
  const solo = tab !== undefined && (tab.kind !== "file" || narrow);
  const tree = treeShown && !solo;

  // Monaco never mounts on a narrow viewport: a file opens in the read-only mobile viewer instead.
  const file =
    tab?.kind === "file" ? (
      narrow ? (
        <MobileFileView key={tabKey(tab)} tab={tab} />
      ) : (
        <FileTab key={tabKey(tab)} tab={tab} root={root} />
      )
    ) : null;

  return (
    <div data-editor-pane tabIndex={-1} className="flex h-full min-h-0 overflow-hidden bg-card outline-none">
      {root === null || !tree ? null : (
        <div className="w-[220px] shrink-0 bg-card-header">
          <FileTree root={root} />
        </div>
      )}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        <div className="flex h-9 shrink-0 items-stretch bg-card-header">
          <div className={cn("flex shrink-0 items-center pl-1.5", solo && "hidden")}>
            <IconButton
              data-touch="off"
              label="Toggle files"
              aria-pressed={tree}
              title={tree ? "Hide files" : "Show files"}
              onClick={() => useEditor.getState().toggleTree()}
              className="size-6 rounded-sm"
            >
              <PanelLeft aria-hidden className="size-3.5" />
            </IconButton>
          </div>
          <EditorTabs />
          <div className="flex shrink-0 items-center pr-2.5 pl-1.5">
            <IconButton
              data-touch="off"
              label="Close editor pane"
              onClick={() => useShellLayout.getState().closeSplit()}
              className="size-6 rounded-sm"
            >
              <X aria-hidden className="size-3.5" />
            </IconButton>
          </div>
        </div>
        <div className="min-h-0 flex-1 overflow-hidden">
          {tab === undefined ? (
            <EditorEmptyState />
          ) : tab.kind === "file" ? (
            <LazyBoundary
              fallback={<div className="flex h-full items-center justify-center text-xs text-subtle-foreground">Loading editor…</div>}
            >
              {isImagePath(tab.path) ? <ImageTab key={tabKey(tab)} tab={tab}>{file}</ImageTab> : file}
            </LazyBoundary>
          ) : (
            <LazyBoundary
              fallback={<div className="flex h-full items-center justify-center text-xs text-subtle-foreground">Loading diff…</div>}
            >
              <DiffTab key={tabKey(tab)} tab={tab} />
            </LazyBoundary>
          )}
        </div>
      </div>
      <QuickOpen key={JSON.stringify([activeHostId, root])} root={root} />
    </div>
  );
}
