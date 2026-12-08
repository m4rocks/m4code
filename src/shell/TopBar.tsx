import { Minus, PanelBottom, PanelLeft, PanelRight, Square, SquareSplitHorizontal, X } from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "@/lib/utils";
import { usePlatform } from "@/platform/usePlatform";
import { useSelection } from "@/runtime/selection";
import { useAppStore } from "@/runtime/store";
import { Button } from "@/ui/button";

import { useShellLayout } from "./layout";

/**
 * The 34px strip above the panels: the window's title, its path, the panel toggles and (on Windows and Linux,
 * where the app draws its own chrome) the window buttons. The strip is a native drag region and a double-click
 * maximises the window.
 */

export interface TopBarProps {
  narrow: boolean;
  onOpenLeft: () => void;
  onOpenRight: () => void;
}

function ToggleButton({
  label,
  active,
  onClick,
  children,
}: {
  label: string;
  active: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Button
      variant="ghost"
      size="icon-xs"
      aria-label={label}
      aria-pressed={active}
      title={label}
      onClick={onClick}
      className={cn(
        "no-drag text-muted-foreground transition-colors hover:text-foreground",
        active && "text-foreground",
      )}
    >
      {children}
    </Button>
  );
}

function shortPath(path: string, home: string | null): string {
  if (home && path.startsWith(home)) return `~${path.slice(home.length)}`;
  return path;
}

export function TopBar({ narrow, onOpenLeft, onOpenRight }: TopBarProps) {
  const platform = usePlatform();
  const activeThreadId = useSelection((state) => state.threadId);
  const leftOpen = useShellLayout((state) => state.leftOpen);
  const rightOpen = useShellLayout((state) => state.rightOpen);
  const editorOpen = useShellLayout((state) => state.editorOpen);
  const terminalOpen = useShellLayout((state) => state.terminalOpen);
  const toggleEditor = useShellLayout((state) => state.toggleEditor);
  const toggleTerminal = useShellLayout((state) => state.toggleTerminal);

  const thread = useAppStore((state) => (activeThreadId ? state.threads[activeThreadId] : undefined));
  const home = useAppStore((state) => state.welcome?.home ?? null);
  const projectPath = useAppStore((state) => state.projects[0]?.path ?? null);

  const title = thread?.title ?? "m4code";
  const path = thread?.cwd ?? projectPath ?? home;
  const nativeWindow = platform?.window ?? null;
  const mac = platform?.platformName === "macos";

  return (
    <header
      data-tauri-drag-region
      onDoubleClick={() => {
        void nativeWindow?.toggleMaximize();
      }}
      className="flex shrink-0 items-center gap-1.5 select-none"
      style={{
        height: "var(--topbar-h)",
        paddingLeft: mac ? 78 : 8,
        paddingRight: nativeWindow ? 0 : 8,
      }}
    >
      <div className="no-drag flex items-center gap-0.5">
        <ToggleButton label={narrow ? "Open sessions" : "Toggle sessions"} active={leftOpen} onClick={onOpenLeft}>
          <PanelLeft />
        </ToggleButton>
      </div>

      <div className="flex min-w-0 flex-1 items-baseline justify-center gap-2" data-tauri-drag-region>
        <span className="truncate font-serif text-sm text-foreground">{title}</span>
        {path && (
          <span className="truncate font-mono text-[11px] text-muted-foreground">
            {shortPath(path, home)}
          </span>
        )}
      </div>

      <div className="no-drag flex items-center gap-0.5">
        <ToggleButton label={narrow ? "Open context" : "Toggle context"} active={rightOpen} onClick={onOpenRight}>
          <PanelRight />
        </ToggleButton>
        <ToggleButton label="Editor mode" active={editorOpen} onClick={toggleEditor}>
          <SquareSplitHorizontal />
        </ToggleButton>
        <ToggleButton label="Toggle terminal" active={terminalOpen} onClick={toggleTerminal}>
          <PanelBottom />
        </ToggleButton>
      </div>

      {nativeWindow && (
        <div className="no-drag ml-1 flex h-full items-stretch">
          <Button
            variant="ghost"
            aria-label="Minimize"
            title="Minimize"
            onClick={() => void nativeWindow.minimize()}
            className="h-full w-11 rounded-none text-muted-foreground hover:text-foreground"
          >
            <Minus />
          </Button>
          <Button
            variant="ghost"
            aria-label="Maximize"
            title="Maximize"
            onClick={() => void nativeWindow.toggleMaximize()}
            className="h-full w-11 rounded-none text-muted-foreground hover:text-foreground"
          >
            <Square className="size-3" />
          </Button>
          <Button
            variant="ghost"
            aria-label="Close"
            title="Close"
            onClick={() => void nativeWindow.close()}
            className="h-full w-11 rounded-none text-muted-foreground hover:bg-destructive-solid hover:text-destructive-solid-foreground"
          >
            <X />
          </Button>
        </div>
      )}
    </header>
  );
}
