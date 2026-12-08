import { FileDiff, FileText, History, X } from "lucide-react";

import { cn } from "@/lib/utils";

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
 * The strip of open tabs. Middle-click closes, like a browser; the dot marks a file with unsaved text.
 */
export function EditorTabs() {
  const tabs = useEditor((store) => store.tabs);
  const active = useEditor((store) => store.active);
  const drafts = useEditor((store) => store.drafts);
  const activate = useEditor((store) => store.activate);
  const close = useEditor((store) => store.close);

  return (
    <div
      aria-label="Open editors"
      className="flex h-9 shrink-0 items-stretch overflow-x-auto border-b border-panel-border bg-background"
    >
      {tabs.map((tab, index) => {
        const title = tabTitle(tab);
        const subtitle = tabSubtitle(tab);
        const dirty = tab.kind === "file" && drafts[tab.path] !== undefined;
        const isActive = index === active;
        return (
          <div
            key={tabKey(tab)}
            onAuxClick={(event) => {
              if (event.button !== 1) return;
              event.preventDefault();
              close(index);
            }}
            className={cn(
              "group flex max-w-[240px] min-w-0 shrink-0 items-center gap-1 border-r border-panel-border pr-1 pl-2.5",
              isActive ? "bg-row-active text-foreground" : "text-muted-foreground hover:bg-row-hover",
            )}
          >
            <button
              type="button"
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
              aria-label={`Close ${title}`}
              title={`Close ${title}`}
              onClick={() => close(index)}
              className="flex size-5 shrink-0 items-center justify-center rounded-sm text-subtle-foreground opacity-0 transition-opacity outline-none hover:bg-secondary hover:text-foreground focus-visible:opacity-100 group-hover:opacity-100"
            >
              <X aria-hidden className="size-3" />
            </button>
          </div>
        );
      })}
    </div>
  );
}
