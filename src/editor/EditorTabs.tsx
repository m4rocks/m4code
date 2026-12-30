import { FileDiff, FileText, History, X } from "lucide-react";
import { useShallow } from "zustand/react/shallow";

import { ConfirmDialog } from "@/components/ConfirmDialog";
import { useAppStore } from "@/runtime/store";
import { cn } from "@/lib/utils";

import { tabKey, tabSubtitle, tabTitle } from "./editor.logic";
import { focusEditorPane } from "./editorCommands";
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
  const tabs = useEditor((store) => store.tabs);
  const hostNames = useAppStore(
    useShallow((s) => {
      const out: Record<string, string> = {};
      for (const tab of tabs) {
        if (tab.kind === "file" && tab.hostId) out[tab.hostId] = s.environments[tab.hostId]?.name ?? tab.hostId;
      }
      return out;
    }),
  );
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
        role="group"
        aria-label="Open editors"
        className="flex min-w-0 flex-1 items-stretch overflow-x-auto bg-card-header"
      >
        {tabs.map((tab, index) => {
          const title = tabTitle(tab);
          const subtitle = tab.kind === "file" && tab.hostId ? hostNames[tab.hostId] ?? tab.hostId : tabSubtitle(tab);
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
                className="flex min-w-0 items-center gap-1.5 rounded-sm py-2 text-left text-xs outline-none focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset"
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
                // The front tab always shows its own way out; hidden close buttons on inactive tabs ignore taps until hovered or focused.
                className={cn(
                  "flex size-5 shrink-0 items-center justify-center rounded-sm text-subtle-foreground transition-opacity outline-none hover:bg-secondary hover:text-foreground focus-visible:pointer-events-auto focus-visible:opacity-100 focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset group-hover:pointer-events-auto group-hover:opacity-100 [@media(pointer:coarse)]:size-7",
                  !isActive && "pointer-events-none opacity-0",
                )}
              >
                <X aria-hidden className="size-3.5" />
              </button>
            </div>
          );
        })}
      </div>

      <ConfirmDialog
        open={closingTab !== undefined}
        size="sm"
        title={`Discard unsaved changes to ${closingTab === undefined ? "this file" : tabTitle(closingTab)}?`}
        action="Discard"
        variant="destructive"
        cancel="Keep editing"
        onConfirm={() => {
          confirmClose();
          focusEditorPane();
        }}
        onCancel={cancelClose}
      >
        The text you typed is not on disk. Save it first to keep it.
      </ConfirmDialog>
    </>
  );
}
