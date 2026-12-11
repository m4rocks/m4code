import { X } from "lucide-react";
import { lazy, Suspense } from "react";

import { useAppStore } from "@/runtime/store";
import { useSelection } from "@/runtime/selection";
import { useShellLayout } from "@/shell/layout";
import { Button } from "@/ui/button";

import { DiffTab } from "./tabs/DiffTab";
import { EditorEmptyState } from "./EditorEmptyState";
import { EditorTabs } from "./EditorTabs";
import { FileTree } from "./FileTree";
import { QuickOpen } from "./QuickOpen";
import { tabKey } from "./editor.logic";
import "./editorCommands";
import { useEditor } from "./editorStore";

/** Monaco is several megabytes of editor; it loads on the first file, not with the conversation. */
const FileTab = lazy(() => import("./tabs/FileTab").then((module) => ({ default: module.FileTab })));

/**
 * The editor pane: the project's files on the left, and a strip of tabs over a Monaco file, a diff review, or the
 * changes one turn made. `editorCommands` is imported for its side effect, so the pane's commands exist even while
 * the pane itself is closed.
 */
export function EditorPane() {
  const tabs = useEditor((store) => store.tabs);
  const active = useEditor((store) => store.active);
  const threadId = useSelection((state) => state.threadId);
  const thread = useAppStore((state) => (threadId === null ? undefined : state.threads[threadId]));
  const projectPath = useAppStore((state) => state.projects[0]?.path ?? null);

  // The session's folder is where the file search runs; without a session, the first project stands in.
  const root = thread?.cwd ?? projectPath ?? null;
  const tab = tabs[active] ?? tabs[tabs.length - 1];

  return (
    <div data-editor-pane className="flex h-full min-h-0 overflow-hidden">
      {root === null ? null : (
        <div className="w-[220px] shrink-0 border-r border-border">
          <FileTree root={root} />
        </div>
      )}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        <div className="flex h-9 shrink-0 items-stretch border-b border-panel-border bg-background">
          <EditorTabs />
          <div className="flex shrink-0 items-center px-1.5">
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              data-touch="off"
              aria-label="Close editor pane"
              title="Close editor pane"
              onClick={() => useShellLayout.getState().closeSplit()}
              className="size-6 rounded-[5px] text-muted-foreground hover:text-foreground"
            >
              <X aria-hidden className="size-[14px]" />
            </Button>
          </div>
        </div>
        <div className="min-h-0 flex-1 overflow-hidden">
          {tab === undefined ? (
            <EditorEmptyState />
          ) : tab.kind === "file" ? (
            <Suspense
              fallback={<div className="flex h-full items-center justify-center text-xs text-subtle-foreground">Loading editor…</div>}
            >
              <FileTab key={tab.path} path={tab.path} />
            </Suspense>
          ) : (
            <DiffTab key={tabKey(tab)} tab={tab} />
          )}
        </div>
      </div>
      <QuickOpen root={root} />
    </div>
  );
}
