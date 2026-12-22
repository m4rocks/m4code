import { CircleQuestionMark, Plus, Search, Settings } from "lucide-react";
import { useMemo, useState } from "react";

import { cn } from "@/lib/utils";
import { usePlatform } from "@/platform/usePlatform";
import { useSelection } from "@/runtime/selection";
import { useAppStore } from "@/runtime/store";
import { SessionList } from "@/sessions/SessionList";
import { startNewSession } from "@/sessions/newSession";
import { APP_SHORTCUTS, formatShortcut } from "@/shell/commands/keybindings";
import { runCommand } from "@/shell/commands/registry";
import { Button } from "@/ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/ui/input-group";

import { UsageFooter } from "./UsageFooter";

/**
 * The sessions panel: search beside Settings, "New session", the unified session list across every connected device
 * and project, and usage limits at the foot.
 */
export function SessionsPanel({ onOpenSession }: { onOpenSession?: () => void } = {}) {
  const home = useSelection((state) => state.threadId === null);
  const [filter, setFilter] = useState("");

  const waiting = useAppStore((state) =>
    Object.values(state.threads).filter((thread) => thread.status === "needsYou" && thread.closedAt === null && !thread.side).length);
  const [filtering, setFiltering] = useState(false);
  // The last one answered, the filter has nothing left to show and lets go.
  if (filtering && waiting === 0) setFiltering(false);

  const query = useMemo(() => filter.trim().toLowerCase(), [filter]);

  const platform = usePlatform();
  const mac = platform?.platformName === "macos";

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col">
      {/* The list reaches the window's top edge, so its first row is where the window is dragged from, holding the
          search and Settings; on macOS it sits under the window buttons. */}
      <div
        data-tauri-drag-region
        className={cn("flex shrink-0 items-center gap-2 px-2 py-2", mac && "mt-7")}
      >
        <InputGroup className="no-drag h-8 min-w-0 flex-1 rounded-md border-transparent bg-row-hover shadow-none">
          <InputGroupAddon align="inline-start" className="pl-2">
            <Search aria-hidden className="size-[13px] text-subtle-foreground" />
          </InputGroupAddon>
          <InputGroupInput
            type="search"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            placeholder="Filter sessions"
            aria-label="Filter sessions"
            className="h-full px-2 text-[14px] placeholder:text-subtle-foreground"
          />
          {waiting > 0 && (
            <InputGroupAddon align="inline-end" className="pr-1">
              <button
                type="button"
                data-touch="off"
                aria-pressed={filtering}
                aria-label={`Show only the ${waiting} waiting for you`}
                title={filtering ? "Show every session" : "Show only the sessions waiting for you"}
                onClick={() => setFiltering(!filtering)}
                className={cn(
                  "flex h-6 items-center gap-1 rounded-[5px] px-1.5 text-[12.5px] font-medium tabular-nums outline-none transition-colors focus-visible:ring-1 focus-visible:ring-ring",
                  filtering ? "bg-info text-sidebar" : "text-info hover:bg-accent",
                )}
              >
                <CircleQuestionMark aria-hidden className="size-[13px]" />
                {waiting}
              </button>
            </InputGroupAddon>
          )}
        </InputGroup>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label="Settings"
          title="Settings"
          onClick={() => runCommand("settings.open")}
          className="no-drag size-7 shrink-0 text-muted-foreground hover:text-foreground"
        >
          <Settings aria-hidden className="size-[16px]" />
        </Button>
      </div>

      <div className="shrink-0 px-2 pb-2">
        <button
          type="button"
          onClick={() => {
            startNewSession(null);
            onOpenSession?.();
          }}
          aria-current={home ? "page" : undefined}
          className={cn(
            "flex h-8 w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 text-[14px] outline-none transition-colors focus-visible:ring-1 focus-visible:ring-ring",
            home && onOpenSession === undefined
              ? "w-[calc(100%+var(--spacing)*2)] rounded-r-none bg-background pr-[calc(var(--spacing)*4.5)]"
              : "text-muted-foreground hover:bg-row-hover hover:text-foreground",
          )}
        >
          <Plus aria-hidden className="size-[15px]" />
          <span className="flex-1 text-left">New session</span>
          {onOpenSession === undefined && (
            <span aria-hidden className="text-[12.5px] tracking-widest text-subtle-foreground">{formatShortcut(APP_SHORTCUTS.newSession)}</span>
          )}
        </button>
      </div>

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <SessionList query={query} waitingOnly={filtering} onOpenSession={onOpenSession} />
      </div>

      <UsageFooter />
    </div>
  );
}
