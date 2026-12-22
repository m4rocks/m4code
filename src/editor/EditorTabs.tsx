import { FileDiff, FileText, History, X } from "lucide-react";

import { useAppStore } from "@/runtime/store";
import { cn } from "@/lib/utils";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/ui/alert-dialog";

import { tabKey, tabSubtitle, tabTitle } from "./editor.logic";
import { useEditor, type EditorTab } from "./editorStore";

function TabIcon({ tab }: { tab: EditorTab }) {
  const className = "size-3 shrink-0";
  switch (tab.kind) {
    case "file":
      return <FileText aria-hidden className={className} />;
    case "diff":
      return <FileDiff aria-hidden className={className} />;
    case "checkpoint":
      return <History aria-hidden className={className} />;
  }
}

/**
 * The strip of open tabs. Middle-click closes, like a browser; the dot marks a file with unsaved text, and closing
 * one of those asks first rather than dropping what the reader typed.
 */
export function EditorTabs() {
  const environments = useAppStore((s) => s.environments);
  const tabs = useEditor((store) => store.tabs);
  const active = useEditor((store) => store.active);
  const drafts = useEditor((store) => store.drafts);
  const activate = useEditor((store) => store.activate);
  const requestClose = useEditor((store) => store.requestClose);
  const closing = useEditor((store) => store.closing);
  const confirmClose = useEditor((store) => store.confirmClose);
  const cancelClose = useEditor((store) => store.cancelClose);

  const closingTab = closing === null ? undefined : tabs[closing];

  return (
    <>
      <div
        aria-label="Open editors"
        className="flex min-w-0 flex-1 items-stretch overflow-x-auto bg-card-header"
      >
        {tabs.map((tab, index) => {
          const title = tabTitle(tab);
          const subtitle = tab.kind === "file" && tab.hostId ? environments[tab.hostId]?.name ?? tab.hostId : tabSubtitle(tab);
          const dirty = tab.kind === "file" && drafts[tabKey(tab)] !== undefined;
          const isActive = index === active;
          return (
            <div
              key={tabKey(tab)}
              onAuxClick={(event) => {
                if (event.button !== 1) return;
                event.preventDefault();
                requestClose(index);
              }}
              className={cn(
                "group flex max-w-[240px] min-w-0 shrink-0 items-center gap-1 pr-1 pl-2.5 transition-colors",
                isActive ? "bg-card text-foreground" : "text-muted-foreground hover:bg-row-hover",
              )}
            >
              <button
                type="button"
                data-touch="off"
                onClick={() => activate(index)}
                aria-current={isActive ? "true" : undefined}
                title={subtitle === null ? title : `${title} — ${subtitle}`}
                className="flex min-w-0 items-center gap-1.5 py-2 text-left text-xs outline-none"
              >
                <TabIcon tab={tab} />
                <span className="truncate">{title}</span>
                {dirty && (
                  <span
                    aria-label="Unsaved changes"
                    title="Unsaved changes"
                    className="size-1.5 shrink-0 rounded-full bg-foreground"
                  />
                )}
              </button>
              <button
                type="button"
                data-touch="off"
                aria-label={`Close ${title}`}
                title={`Close ${title}`}
                onClick={() => requestClose(index)}
                // The front tab always shows its own way out, so the pane's is not taken for it.
                className={cn(
                  "flex size-5 shrink-0 items-center justify-center rounded-sm text-subtle-foreground transition-opacity outline-none hover:bg-secondary hover:text-foreground focus-visible:opacity-100 group-hover:opacity-100",
                  !isActive && "opacity-0",
                )}
              >
                <X aria-hidden className="size-[13px]" />
              </button>
            </div>
          );
        })}
      </div>

      <AlertDialog
        open={closingTab !== undefined}
        onOpenChange={(open) => {
          if (!open) cancelClose();
        }}
      >
        <AlertDialogContent size="sm">
          <AlertDialogHeader>
            <AlertDialogTitle>
              Discard unsaved changes to {closingTab === undefined ? "this file" : tabTitle(closingTab)}?
            </AlertDialogTitle>
            <AlertDialogDescription>
              The text you typed is not on disk. Save it first to keep it.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep editing</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={confirmClose}>
              Discard
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
