import { GalleryVerticalEnd, Minus, PanelBottom, PanelLeft, Square, X } from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "@/lib/utils";
import { usePlatform } from "@/platform/usePlatform";
import { useSelection } from "@/runtime/selection";
import { useAppStore } from "@/runtime/store";

import { hidesLeft, useShellLayout } from "./layout";

/**
 * The strip above the panels: the open session's title and folder on the left, the toggles for the sessions list, the
 * cards column and the shell on the right, and — where the app draws its own chrome — the window buttons.
 * It is the window's own background, with no line under it; the panels below are cards in the gutter.
 */

export interface TopBarProps {
  narrow: boolean;
  onOpenLeft: () => void;
  onOpenRight: () => void;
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
    <button
      type="button"
      aria-label={label}
      aria-pressed={active}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "no-drag grid size-[22px] shrink-0 place-items-center rounded-md text-muted-foreground outline-none transition-colors",
        "hover:bg-row-hover hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring",
        active && "text-foreground",
        disabled && "pointer-events-none opacity-40",
      )}
    >
      {children}
    </button>
  );
}

/** The last two segments of a path, the way the old title bar showed a folder. */
function shortPath(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.length <= 2 ? path : `…/${parts.slice(-2).join("/")}`;
}

export function TopBar({ narrow, onOpenLeft, onOpenRight }: TopBarProps) {
  const platform = usePlatform();
  const activeThreadId = useSelection((state) => state.threadId);
  const leftOpen = useShellLayout((state) => state.leftOpen);
  const rightOpen = useShellLayout((state) => state.rightOpen);
  const terminalOpen = useShellLayout((state) => state.terminalOpen);
  const leftWidth = useShellLayout((state) => state.leftWidth);
  const expanded = useShellLayout((state) => state.expanded);
  const toggleTerminal = useShellLayout((state) => state.toggleTerminal);
  const editing = hidesLeft(expanded);

  const thread = useAppStore((state) => (activeThreadId ? state.threads[activeThreadId] : undefined));
  const nativeWindow = platform?.window ?? null;
  const mac = platform?.platformName === "macos";
  const sidebarShown = !narrow && leftOpen && !editing;
  // The title sits over the conversation, so with the session list open it starts past the list's edge; macOS keeps
  // room for its window buttons either way.
  const titleStart = Math.max(mac ? 80 : 10, sidebarShown ? leftWidth + 12 : 0);

  const title = thread?.title ?? "m4code";
  const cwd = thread?.cwd ?? null;

  return (
    <header
      data-tauri-drag-region
      onDoubleClick={() => {
        void nativeWindow?.toggleMaximize();
      }}
      className="relative flex shrink-0 select-none items-center gap-1.5"
      style={{ height: "var(--topbar-h)", paddingLeft: titleStart, paddingRight: nativeWindow ? 0 : 6 }}
    >
      {/* The session list's divider runs to the top of the window, so the bar carries the part above it. A mode that
          gives the sidebar up has no divider to carry. */}
      {sidebarShown ? (
        <div aria-hidden className="absolute inset-y-0 w-px bg-border" style={{ left: leftWidth }} />
      ) : null}

      <div className="flex min-w-0 flex-1 items-center gap-2" data-tauri-drag-region>
        <span className="min-w-0 shrink truncate text-[13px] font-medium text-foreground">{title}</span>
        {cwd === null ? null : (
          <span className="min-w-0 truncate text-[11.5px] text-subtle-foreground" title={cwd}>
            {shortPath(cwd)}
          </span>
        )}
      </div>

      <div className="no-drag flex items-center gap-0.5">
        <IconButton
          label={narrow ? "Open sessions" : "Toggle sessions"}
          active={leftOpen && !editing}
          onClick={onOpenLeft}
        >
          <PanelLeft className="size-4" />
        </IconButton>
        <IconButton
          label={narrow ? "Open context" : "Toggle context"}
          active={rightOpen && !editing}
          onClick={onOpenRight}
        >
          <GalleryVerticalEnd className="size-4" />
        </IconButton>
        <IconButton label="Toggle shell" active={terminalOpen} onClick={toggleTerminal}>
          <PanelBottom className="size-4" />
        </IconButton>
      </div>

      {nativeWindow === null ? null : (
        <div className="no-drag ml-1 flex h-full items-stretch">
          <button
            type="button"
            aria-label="Minimize"
            title="Minimize"
            onClick={() => void nativeWindow.minimize()}
            className="grid h-full w-11 place-items-center text-muted-foreground transition-colors hover:bg-row-hover hover:text-foreground"
          >
            <Minus className="size-3.5" />
          </button>
          <button
            type="button"
            aria-label="Maximize"
            title="Maximize"
            onClick={() => void nativeWindow.toggleMaximize()}
            className="grid h-full w-11 place-items-center text-muted-foreground transition-colors hover:bg-row-hover hover:text-foreground"
          >
            <Square className="size-3" />
          </button>
          <button
            type="button"
            aria-label="Close"
            title="Close"
            onClick={() => void nativeWindow.close()}
            className="grid h-full w-11 place-items-center text-muted-foreground transition-colors hover:bg-destructive-solid hover:text-destructive-solid-foreground"
          >
            <X className="size-3.5" />
          </button>
        </div>
      )}
    </header>
  );
}
