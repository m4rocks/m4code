import { CircleQuestionMark, ArrowLeft, Minus, PanelLeft, PanelRight, Square, SquareTerminal, X } from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "@/lib/utils";
import { Button } from "@/ui/button";
import { usePlatform } from "@/platform/usePlatform";
import { useSelection } from "@/runtime/selection";
import { useAppStore } from "@/runtime/store";
import { toggleTerminal, useTerminalOpen } from "@/terminal/tabs.logic";

import { runCommand } from "./commands/registry";
import { hidesLeft, useShellLayout } from "./layout";

/**
 * The strip above the panels: the sessions toggle and the open session's title and folder on the left, the toggles for
 * the right column and the shell on the right, and — where the app draws its own chrome — the window buttons.
 * It is the top of the sheet, with no line under it.
 */

export interface TopBarProps {
  narrow: boolean;
  /** The bar reaches the window's right edge, so it holds the window buttons; else the right column does. */
  windowButtons: boolean;
  onOpenLeft: () => void;
  onOpenRight: () => void;
  onCloseOverlay?: () => void;
}

function IconButton({
  label,
  active,
  onClick,
  disabled,
  children,
}: {
  label: string;
  active?: boolean;
  onClick: () => void;
  disabled?: boolean;
  children: ReactNode;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      aria-label={label}
      aria-pressed={active}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className={cn("no-drag relative size-7 text-muted-foreground hover:text-foreground", active && "bg-row-active text-foreground")}
    >
      {children}
    </Button>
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
      <button
        type="button"
        aria-label="Minimize"
        title="Minimize"
        onClick={() => void nativeWindow.minimize()}
        className="grid h-full w-11 place-items-center text-muted-foreground transition-colors hover:bg-row-hover hover:text-foreground"
      >
        <Minus className="size-[15px]" />
      </button>
      <button
        type="button"
        aria-label="Maximize"
        title="Maximize"
        onClick={() => void nativeWindow.toggleMaximize()}
        className="grid h-full w-11 place-items-center text-muted-foreground transition-colors hover:bg-row-hover hover:text-foreground"
      >
        <Square className="size-[13px]" />
      </button>
      <button
        type="button"
        aria-label="Close"
        title="Close"
        onClick={() => void nativeWindow.close()}
        className="grid h-full w-11 place-items-center text-muted-foreground transition-colors hover:bg-destructive-solid hover:text-destructive-solid-foreground"
      >
        <X className="size-[15px]" />
      </button>
    </div>
  );
}

export function TopBar({ narrow, windowButtons, onOpenLeft, onOpenRight, onCloseOverlay }: TopBarProps) {
  const platform = usePlatform();
  const activeThreadId = useSelection((state) => state.threadId);
  const leftOpen = useShellLayout((state) => state.leftOpen);
  const rightOpen = useShellLayout((state) => state.rightOpen);
  const terminalOpen = useTerminalOpen();
  const split = useShellLayout((state) => state.split);
  const leftHiddenBySplit = hidesLeft(split);

  const thread = useAppStore((state) => (activeThreadId ? state.threads[activeThreadId] : undefined));
  const mac = platform?.platformName === "macos";
  // The bar starts right of the session list or its rail, which keep macOS's window buttons; with both gone, the bar does.
  const sidebarShown = !narrow && leftOpen && !leftHiddenBySplit;
  // The rail shows each waiting session itself.
  const railShown = !narrow && leftOpen && leftHiddenBySplit;
  const waiting = useAppStore((state) => sidebarShown || railShown ? 0 : Object.values(state.threads).filter((other) =>
    other.status === "needsYou" && other.closedAt === null && other.parentId === null && other.id !== activeThreadId).length);
  const barStart = mac && !sidebarShown && !railShown ? 84 : 8;

  const title = thread?.title ?? "m4code";
  const cwd = thread?.cwd ?? null;

  return (
    <header
      // Tauri's drag region maximizes on a double click of the bar itself; a handler here would also catch double
      // clicks that bubble up from the buttons.
      data-tauri-drag-region
      // The padding eases on the session list's own curve (`[data-panes-moving]` in theme.css): switched at once, the
      // bar would run under macOS's window buttons until the list had grown in.
      className="relative flex shrink-0 select-none items-center gap-1.5 transition-[padding-left] duration-[220ms] ease-[cubic-bezier(0.32,0.72,0,1)]"
      style={{ height: "var(--topbar-h)", paddingLeft: barStart, paddingRight: 8 }}
    >

      {/* First in the bar, so it is in reach whether the session list is shown or hidden. */}
      {narrow ? (
        <IconButton
          label={onCloseOverlay ? "Back to conversation" : "Back to sessions"}
          onClick={onCloseOverlay ?? onOpenLeft}
        >
          <ArrowLeft className="size-[17px]" />
        </IconButton>
      ) : (
        <IconButton
          label={waiting === 0 ? "Toggle sessions" : `Toggle sessions, ${waiting} waiting for you`}
          active={leftOpen && !leftHiddenBySplit}
          onClick={onOpenLeft}
        >
          <PanelLeft className="size-[17px]" />
        </IconButton>
      )}
      {/* With the list gone, this is all that says another session wants an answer. */}
      {!narrow && waiting > 0 && (
        <button type="button" tabIndex={-1} aria-hidden onClick={onOpenLeft}
          className="no-drag flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-[13px] font-medium text-info tabular-nums transition-colors hover:bg-row-hover">
          <CircleQuestionMark className="size-[13px]" />
          {waiting}
        </button>
      )}

      {/* On a phone a tap on the title goes to the top of the conversation, as a tap on the status bar does in a native
          app: the page itself never scrolls, so iOS has nothing to scroll there. */}
      <div
        className="flex min-w-0 flex-1 items-center gap-2"
        data-tauri-drag-region
        onClick={narrow ? () => runCommand("conversation.top") : undefined}
      >
        <span className="min-w-0 shrink truncate text-[15px] font-semibold text-foreground">{title}</span>
        {/* A phone has room for the title or the folder; the chips under the box name the project. */}
        {cwd === null || narrow ? null : (
          <span className="min-w-0 truncate text-[13px] text-subtle-foreground" title={cwd}>
            {shortPath(cwd)}
          </span>
        )}
      </div>

      <div className="no-drag flex items-center gap-1">
        {onCloseOverlay ? (
          <IconButton label="Close panel" onClick={onCloseOverlay}>
            <X className="size-[18px]" />
          </IconButton>
        ) : (
          <>
            <IconButton
              label={narrow ? "Open context" : "Toggle context"}
              active={!narrow && rightOpen && split === null}
              onClick={onOpenRight}
            >
              <PanelRight className="size-[17px]" />
            </IconButton>
            <IconButton label="Toggle terminal" active={terminalOpen} onClick={toggleTerminal}>
              <SquareTerminal className="size-[17px]" />
            </IconButton>
          </>
        )}
      </div>

      {windowButtons && <WindowButtons />}
    </header>
  );
}
