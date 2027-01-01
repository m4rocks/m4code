import { CircleQuestionMark, ArrowLeft, Ellipsis, Minus, PanelLeft, PanelRight, Square, SquareTerminal, X } from "lucide-react";
import type { ComponentProps } from "react";
import { useShallow } from "zustand/react/shallow";

import { cn } from "@/lib/utils";
import { IconButton } from "@/ui/button";
import { usePlatform } from "@/platform/usePlatform";
import { useSelection } from "@/runtime/selection";
import { useSessionChanges } from "@/runtime/sessionChanges";
import { placeName } from "@/sessions/sessionList.logic";
import { useAppStore } from "@/runtime/store";
import { toggleTerminal, useTerminalOpen } from "@/terminal/tabs.logic";

import { runCommand } from "./commands/registry";
import { useShellLayout } from "./layout";

/**
 * The strip above the panels: the sessions toggle and the open session's title and folder on the left, the toggles for
 * the right column and the shell on the right, and — where the app draws its own chrome — the window buttons.
 * It is the top of the sheet, with no line under it.
 *
 * On a phone the title has a line to itself, over the project and the device the session runs on.
 */

export interface TopBarProps {
  narrow: boolean;
  /** The bar reaches the window's right edge, so it holds the window buttons; else the right column does. */
  windowButtons: boolean;
  /** The session list is folded into its rail, because the conversation needs the room. */
  leftRail: boolean;
  onOpenLeft: () => void;
  onOpenRight: () => void;
  /** On a phone, what covers the conversation: the bar names it and leads back instead of offering its toggles. */
  mobilePane: "split" | "terminal" | null;
  onClosePane: () => void;
}

function BarButton({ active, className, ...props }: ComponentProps<typeof IconButton> & { active?: boolean }) {
  return (
    <IconButton
      aria-pressed={active}
      className={cn("no-drag relative size-7", active && "bg-row-active text-foreground", className)}
      {...props}
    />
  );
}

/** The last two segments of a path, the way the old title bar showed a folder. */
function shortPath(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.length <= 2 ? path : `…/${parts.slice(-2).join("/")}`;
}

/** Minimize, maximize and close, where the app draws its own chrome: macOS keeps its traffic lights over the content. */
export function WindowButtons() {
  const platform = usePlatform();
  const nativeWindow = platform?.platformName === "macos" ? null : (platform?.window ?? null);
  if (nativeWindow === null) return null;
  return (
    <div className="no-drag ml-1 flex h-full items-stretch">
      {([
        ["Minimize", Minus, "size-4", nativeWindow.minimize],
        ["Maximize", Square, "size-3.5", nativeWindow.toggleMaximize],
        ["Close", X, "size-4", nativeWindow.close],
      ] as const).map(([label, Icon, size, act]) => (
        <button
          key={label}
          type="button"
          aria-label={label}
          title={label}
          onClick={() => void act()}
          className={cn(
            "grid h-full w-11 place-items-center text-muted-foreground transition-colors",
            label === "Close" ? "hover:bg-destructive-solid hover:text-destructive-solid-foreground" : "hover:bg-row-hover hover:text-foreground",
          )}
        >
          <Icon className={size} />
        </button>
      ))}
    </div>
  );
}

/** The project a session works in and the device it runs on, for the phone's second line. */
function useSessionPlace(threadId: string | null, narrow: boolean): string | null {
  return useAppStore((state) => {
    // The wide bar never draws the place line, so it should not subscribe the thread/host/project lookup either.
    if (!narrow) return null;
    const thread = threadId === null ? undefined : state.threads[threadId];
    if (thread === undefined) return null;
    const hostId = state.threadHosts[thread.id] ?? state.primaryHostId;
    const host = hostId === null ? undefined : state.environments[hostId];
    const project = (host?.projects ?? state.projects).find((candidate) => candidate.id === thread.projectId);
    const device = host?.name ?? (hostId === null ? undefined : state.remoteHosts[hostId]?.name);
    return [placeName(thread, project?.name), device].filter(Boolean).join(" · ");
  });
}

export function TopBar({ narrow, windowButtons, leftRail, onOpenLeft, onOpenRight, mobilePane, onClosePane }: TopBarProps) {
  const platform = usePlatform();
  const activeThreadId = useSelection((state) => state.threadId);
  const leftOpen = useShellLayout((state) => state.leftOpen);
  const rightOpen = useShellLayout((state) => state.rightOpen);
  const terminalOpen = useTerminalOpen();
  const split = useShellLayout((state) => state.split);

  // Only the fields the bar draws, so a thread update elsewhere does not re-render it.
  const thread = useAppStore(
    useShallow((state) => {
      const found = activeThreadId ? state.threads[activeThreadId] : undefined;
      return found === undefined
        ? undefined
        : {
            title: found.title,
            titlePending: found.titlePending,
            projectId: found.projectId,
            parentId: found.parentId,
            cwd: found.cwd,
          };
    }),
  );
  const changing = useSessionChanges((state) => (activeThreadId ? state.changing[activeThreadId] : undefined));
  const mac = platform?.platformName === "macos";
  // The bar starts right of the session list or its rail, which keep macOS's window buttons; with both gone, the bar does.
  const sidebarShown = !narrow && leftOpen && !leftRail;
  // The rail shows each waiting session itself.
  const railShown = !narrow && leftOpen && leftRail;
  const waiting = useAppStore((state) => {
    if (sidebarShown || railShown) return 0;
    let count = 0;
    for (const other of Object.values(state.threads)) {
      if (other.status === "needsYou" && other.closedAt === null && other.parentId === null && other.id !== activeThreadId) {
        count++;
      }
    }
    return count;
  });
  const barStart = mac && !sidebarShown && !railShown ? 84 : 8;

  const place = useSessionPlace(activeThreadId, narrow);
  const title = mobilePane === "terminal" ? "Terminal" : (thread?.title ?? (narrow ? "New session" : "m4code"));
  // A session with no project works in a scratch folder, whose path says nothing.
  const cwd = thread === undefined || (thread.projectId === null && thread.parentId === null) ? null : thread.cwd;

  return (
    <header
      // The shell's drag region maximizes on a double click of the bar itself; a handler here would also catch double
      // clicks that bubble up from the buttons.
      data-drag-region
      // The start moves in step with the panes (`PANE_MOTION`), so the toggle never passes under macOS's buttons.
      className="relative flex shrink-0 select-none items-center gap-1.5 transition-[padding-left] duration-[220ms] ease-[cubic-bezier(0.32,0.72,0,1)] motion-reduce:transition-none"
      style={{ height: "var(--topbar-h)", paddingLeft: barStart, paddingRight: 8 }}
    >

      {/* First in the bar, so it is in reach whether the session list is shown or hidden. */}
      {narrow ? (
        <BarButton
          label={mobilePane === null ? "Back to sessions" : "Back to conversation"}
          onClick={mobilePane === null ? onOpenLeft : onClosePane}
        >
          <ArrowLeft className="size-5" />
        </BarButton>
      ) : (
        <BarButton
          label={waiting === 0 ? "Toggle sessions" : `Toggle sessions, ${waiting} waiting for you`}
          active={leftOpen && !leftRail}
          onClick={onOpenLeft}
        >
          <PanelLeft className="size-4" />
        </BarButton>
      )}
      {/* With the list gone, this is all that says another session wants an answer. */}
      {!narrow && waiting > 0 && (
        <button type="button" tabIndex={-1} aria-hidden onClick={onOpenLeft}
          className="no-drag flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-2sm font-medium text-info tabular-nums transition-colors hover:bg-row-hover">
          <CircleQuestionMark className="size-3.5" />
          {waiting}
        </button>
      )}

      {/* On a phone a tap on the title goes to the top of the conversation, as a tap on the status bar does in a native
          app: the page itself never scrolls, so iOS has nothing to scroll there. */}
      <div
        className={cn("flex min-w-0 flex-1", narrow ? "flex-col justify-center" : "items-center gap-2")}
        data-drag-region
        onClick={narrow && mobilePane === null ? () => runCommand("conversation.top") : undefined}
      >
        <span
          className={cn(
            "min-w-0 shrink truncate text-base leading-5 font-semibold text-foreground",
            // A title still being written — a regeneration, or the provisional one until the model's arrives — draws
            // the same skeleton as the list's rows, so the provisional text never shows. Not on the terminal pane's
            // own label, nor with no session open.
            mobilePane !== "terminal" && thread !== undefined && (thread.titlePending === true || changing?.includes("title")) && "skeleton",
          )}
        >
          {title}
        </span>
        {narrow ? (
          place && <span className="min-w-0 truncate text-xs leading-4 text-subtle-foreground">{place}</span>
        ) : cwd === null ? null : (
          <span className="min-w-0 truncate text-2sm text-subtle-foreground" title={cwd}>
            {shortPath(cwd)}
          </span>
        )}
      </div>

      <div className="no-drag flex items-center gap-1">
        {mobilePane === null ? (
          <>
            <BarButton
              label={narrow ? "Open context" : "Toggle context"}
              active={!narrow && rightOpen && split === null}
              onClick={onOpenRight}
            >
              {narrow ? <Ellipsis className="size-5" /> : <PanelRight className="size-4" />}
            </BarButton>
            {/* On a phone the menu is last, in the corner a thumb expects it. */}
            <BarButton
              label={narrow ? "Open terminal" : "Toggle terminal"}
              active={!narrow && terminalOpen}
              onClick={toggleTerminal}
              className={narrow ? "-order-1" : undefined}
            >
              <SquareTerminal className={narrow ? "size-5" : "size-4"} />
            </BarButton>
          </>
        ) : null}
      </div>

      {windowButtons && <WindowButtons />}
    </header>
  );
}
