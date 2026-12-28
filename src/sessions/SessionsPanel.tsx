import { CircleQuestionMark, Plus, Search, Settings, SquarePen } from "lucide-react";
import { useMemo, useState } from "react";

import { cn } from "@/lib/utils";
import { usePlatform } from "@/platform/usePlatform";
import { useSelection } from "@/runtime/selection";
import { useAppStore } from "@/runtime/store";
import { SessionList } from "@/sessions/SessionList";
import { startNewSession } from "@/sessions/newSession";
import { APP_SHORTCUTS, formatShortcut } from "@/shell/commands/keybindings";
import { runCommand } from "@/shell/commands/registry";
import { UpdateIndicator } from "@/shell/UpdateIndicator";
import { Button, IconButton } from "@/ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/ui/input-group";

import { UsageButton, UsageFooter } from "./UsageFooter";

/**
 * The sessions panel: search beside Settings and the update indicator, "New session", the unified session list
 * across every connected device and project, and usage limits at the foot. As a phone's page (`onOpenSession`) it
 * keeps the list to itself: usage, updates and Settings are buttons beside the title, and search and "New session"
 * sit at the foot, under the thumb.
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

  const phone = onOpenSession !== undefined;
  const search = (
    <InputGroup className={cn("no-drag min-w-0 flex-1 border-transparent shadow-none", phone ? "h-11 rounded-full bg-card" : "h-8 rounded-md bg-row-hover")}>
      <InputGroupAddon align="inline-start" className={phone ? "pl-3.5" : "pl-2"}>
        <Search aria-hidden className={cn("text-subtle-foreground", phone ? "size-[16px]" : "size-[13px]")} />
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
        <InputGroupAddon align="inline-end" className={phone ? "pr-2" : "pr-1"}>
          <button
            type="button"
            data-touch="off"
            aria-pressed={filtering}
            aria-label={`Show only the ${waiting} waiting for you`}
            title={filtering ? "Show every session" : "Show only the sessions waiting for you"}
            onClick={() => setFiltering(!filtering)}
            className={cn(
              phone ? "h-8 rounded-full px-2.5" : "h-6 rounded-[5px] px-1.5",
              "flex items-center gap-1 text-[12.5px] font-medium tabular-nums outline-none transition-colors focus-visible:ring-1 focus-visible:ring-ring",
              filtering ? "bg-info text-sidebar" : "text-info hover:bg-accent",
            )}
          >
            <CircleQuestionMark aria-hidden className="size-[13px]" />
            {waiting}
          </button>
        </InputGroupAddon>
      )}
    </InputGroup>
  );
  const settings = (
    <IconButton label="Settings" onClick={() => runCommand("settings.open")} className="no-drag size-7 shrink-0">
      <Settings aria-hidden className={phone ? "size-[19px]" : "size-[16px]"} />
    </IconButton>
  );
  const newSession = () => {
    startNewSession(null);
    onOpenSession?.();
  };

  if (phone) {
    return (
      <div className="flex h-full min-h-0 flex-1 flex-col">
        <header className="flex shrink-0 items-center pt-2 pr-2 pb-1 pl-4">
          <h1 className="min-w-0 flex-1 truncate text-[22px] font-semibold tracking-tight text-foreground">Sessions</h1>
          <UsageButton />
          <UpdateIndicator narrow={true} />
          {settings}
        </header>
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <SessionList query={query} waitingOnly={filtering} onOpenSession={onOpenSession} />
        </div>
        <div className="flex shrink-0 items-center gap-2 px-3 pt-1.5 pb-2">
          {search}
          <Button type="button" aria-label="New session" title="New session" onClick={newSession} className="size-11 shrink-0 rounded-full p-0">
            <SquarePen aria-hidden className="size-[19px]" />
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col">
      {/* The list reaches the window's top edge, so its first row is where the window is dragged from, holding the
          search and Settings; on macOS it sits under the window buttons. */}
      <div
        data-drag-region
        className={cn("flex shrink-0 items-center gap-2 px-2 py-2", mac && "mt-7")}
      >
        {search}
        <UpdateIndicator narrow={false} />
        {settings}
      </div>

      <div className="shrink-0 px-2 pb-2">
        <button
          type="button"
          onClick={newSession}
          aria-current={home ? "page" : undefined}
          className={cn(
            // No colour transition: picked, it takes the sheet's shape at once and has to take its colour with it.
            "flex h-8 w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 text-[14px] outline-none focus-visible:ring-1 focus-visible:ring-ring",
            home
              ? "w-[calc(100%+var(--spacing)*2)] rounded-r-none bg-background pr-[calc(var(--spacing)*4.5)]"
              : "text-muted-foreground hover:bg-row-hover hover:text-foreground",
          )}
        >
          <Plus aria-hidden className="size-[15px]" />
          <span className="flex-1 text-left">New session</span>
          <span aria-hidden className="text-[12.5px] tracking-widest text-subtle-foreground">{formatShortcut(APP_SHORTCUTS.newSession)}</span>
        </button>
      </div>

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <SessionList query={query} waitingOnly={filtering} />
      </div>

      <UsageFooter />
    </div>
  );
}
