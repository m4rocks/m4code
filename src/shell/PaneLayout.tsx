import { useEffect, useLayoutEffect, useRef, type ReactNode, type RefObject } from "react";
import type { Layout, LayoutChangedMeta, PanelImperativeHandle } from "react-resizable-panels";

import { useNarrow } from "@/hooks/useMediaQuery";
import { cn } from "@/lib/utils";
import { useTerminalOpen } from "@/terminal/tabs.logic";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@/ui/resizable";

import {
  COLUMN_WIDTHS,
  hidesLeft,
  loadSizes,
  loadWidth,
  saveSizes,
  saveWidth,
  syncPanel,
  useShellLayout,
  withoutCollapsed,
} from "./layout";

/**
 * The one pane layout of the app: one flat surface for the top bar, the conversation and the sidebar, separated by
 * hairlines that double as resize handles, and the right sidebar as a stack of cards on that surface.
 *
 * `preset="editor"` keeps chat and gives it an editor beside it, and minimises the right sidebar (D54). Panels are
 * slots: the timeline, composer, editor and terminal arrive through these props.
 *
 * The tree never changes shape. A hidden pane is collapsed to zero rather than left out of the tree, because
 * adding or removing a panel rebuilds the groups around it and React remounts everything inside them: the
 * conversation would lose its draft and its scroll position, and the editor its undo history. It also keeps the
 * terminal's xterms — and the shells behind them — alive while the pane is hidden.
 */

export type PanePreset = "default" | "editor";

export interface PaneLayoutProps {
  preset?: PanePreset;
  left?: ReactNode;
  main?: ReactNode;
  /** False when the main slot draws its own panels, as the GitHub pane does. */
  mainCard?: boolean;
  /** The right column: the inspector's own stack of cards, so this slot is not a card itself. */
  right?: ReactNode;
  /** The right column holds a view that wants the room, as the GitHub pane does: wider, and no hairline before it. */
  rightWide?: boolean;
  editor?: ReactNode;
  /** A terminal under the conversation, opened from the top bar; each session opens and closes its own. */
  bottom?: ReactNode;
  /** The top bar: over everything right of the session list, which takes the window's full height. */
  top?: ReactNode;
  /** Drawn over everything under the top bar, as the right column is when the window is too narrow for it. */
  overlay?: ReactNode;
  className?: string;
}

// The separator's grab area is wider than its 1px line, so the pointer is rarely over the line itself: the library's
// own `data-separator="hover"` lights it instead of `:hover`. Every separator carries shadcn's grip, shown only while
// the pointer is on it or it is being dragged, so a pane reads as movable without the grips standing in the way.
const grip =
  "[&>div]:opacity-0 [&>div]:transition-opacity data-[separator=hover]:[&>div]:opacity-100 data-[separator=active]:[&>div]:opacity-100";
const line = cn(
  "bg-border transition-colors hover:bg-resize-handle-hover data-[separator=hover]:bg-resize-handle-hover data-[separator=active]:bg-resize-handle-hover",
  grip,
);

/**
 * The right column's own edge: no hairline, because the cards draw their own outlines. The 6px gutter lights up
 * faintly under the pointer, with the grip in it, so the column shows it can be moved only when asked.
 */
const rightHandle = cn(
  "w-[6px] bg-transparent transition-colors data-[separator=hover]:bg-resize-handle-hover/40 data-[separator=active]:bg-resize-handle-hover/60",
  grip,
);

function remember(group: string) {
  return (layout: Layout, meta: LayoutChangedMeta): void => {
    if (meta.isUserInteraction) saveSizes(group, withoutCollapsed(layout));
  };
}

/** How long a pane takes to open, close or change width when the app moves it; a drag follows the pointer instead. */
const PANE_MOTION_MS = 220;

/** Marks only the panel group whose own pane changed, so nested groups keep instant pixel-size layout. */
function useGroupMotion(root: RefObject<HTMLDivElement | null>, groupId: string, key: string): void {
  const last = useRef(key);
  useLayoutEffect(() => {
    if (last.current === key) return;
    last.current = key;
    const element = root.current?.querySelector<HTMLElement>(`#${groupId}`);
    if (element == null) return;
    element.setAttribute("data-panes-moving", "");
    const timer = window.setTimeout(() => element.removeAttribute("data-panes-moving"), PANE_MOTION_MS + 80);
    return () => {
      window.clearTimeout(timer);
      element.removeAttribute("data-panes-moving");
    };
  }, [root, groupId, key]);
}

export function PaneLayout({
  preset = "default",
  left,
  main,
  mainCard = true,
  right,
  rightWide = false,
  editor,
  bottom,
  top,
  overlay,
  className,
}: PaneLayoutProps) {
  const narrow = useNarrow();
  const leftOpen = useShellLayout((state) => state.leftOpen);
  const rightOpen = useShellLayout((state) => state.rightOpen);
  const expanded = useShellLayout((state) => state.expanded);
  const terminalOpen = useTerminalOpen();

  const leftPanel = useRef<PanelImperativeHandle | null>(null);
  const rightPanel = useRef<PanelImperativeHandle | null>(null);
  const editorPanel = useRef<PanelImperativeHandle | null>(null);
  const terminalPanel = useRef<PanelImperativeHandle | null>(null);

  const showLeft = !narrow && leftOpen && left != null && !hidesLeft(expanded);
  const showRight = !narrow && rightOpen && right != null && preset !== "editor";
  const showEditor = !narrow && expanded === "editor" && editor != null && preset === "editor";
  const showTerminal = terminalOpen && bottom != null;
  // A collapsed pane is still in the tree (see above), so it is made inert: Tab and screen readers skip what is hidden.

  // The cards and the GitHub pane share the right column, each at the width it was last dragged to, kept across
  // restarts; switching between them gives each its own back.
  const rightColumn = rightWide ? "github" : "cards";
  const wide = useRef(rightWide);
  useEffect(() => {
    if (wide.current === rightWide) return;
    wide.current = rightWide;
    // A frame later, once the panel has taken the new limits: the cards' maximum would clamp the GitHub pane, and its
    // minimum the cards.
    const target = loadWidth(rightWide ? "github" : "cards");
    const frame = requestAnimationFrame(() => rightPanel.current?.resize(target));
    return () => cancelAnimationFrame(frame);
  }, [rightWide]);

  const rememberColumns = (_layout: Layout, meta: LayoutChangedMeta) => {
    if (!meta.isUserInteraction) return;
    if (showLeft) saveWidth("left", leftPanel.current?.getSize().inPixels ?? 0);
  };
  const rememberRight = (_layout: Layout, meta: LayoutChangedMeta) => {
    if (!meta.isUserInteraction) return;
    if (showRight) saveWidth(rightColumn, rightPanel.current?.getSize().inPixels ?? 0);
  };

  // Only the group whose own pane moved eases to its new width; nested groups (like the right cards when the left
  // sidebar toggles) keep instant layout so `preserve-pixel-size` never lags behind a CSS transition.
  const root = useRef<HTMLDivElement | null>(null);
  useGroupMotion(root, "columns", String(showLeft));
  useGroupMotion(root, "content-split", `${showRight}:${rightWide}`);
  useGroupMotion(root, "chat-editor", String(showEditor));
  useGroupMotion(root, "rows", String(showTerminal));

  // Before paint, so a pane that starts closed never flashes open for a frame. Each pane syncs only on its own flag.
  useLayoutEffect(() => {
    syncPanel(leftPanel.current, showLeft);
  }, [showLeft]);
  useLayoutEffect(() => {
    syncPanel(rightPanel.current, showRight);
  }, [showRight]);
  useLayoutEffect(() => {
    syncPanel(editorPanel.current, showEditor);
  }, [showEditor]);
  useLayoutEffect(() => {
    syncPanel(terminalPanel.current, showTerminal);
  }, [showTerminal]);

  return (
    <div ref={root} className={cn("flex min-h-0 flex-1 bg-background", className)}>
      <ResizablePanelGroup orientation="horizontal" id="columns" onLayoutChanged={rememberColumns} className="h-full">
        <ResizablePanel
          id="left"
          panelRef={leftPanel}
          collapsible
          collapsedSize={0}
          defaultSize={loadWidth("left")}
          minSize={COLUMN_WIDTHS.left.min}
          maxSize={COLUMN_WIDTHS.left.max}
          groupResizeBehavior="preserve-pixel-size"
          className="min-w-0"
        >
          <div inert={!showLeft} className="h-full min-h-0 overflow-hidden bg-background">{left}</div>
        </ResizablePanel>
        <ResizableHandle withHandle className={cn(line, !showLeft && "hidden")} />

        <ResizablePanel id="center" minSize="30" className="min-w-0">
          {/* The session list runs the window's full height; the top bar and everything under it sit beside it. */}
          <div className="flex h-full min-h-0 flex-col">
            {top}
            <div className="relative flex min-h-0 flex-1 flex-col">
              <ResizablePanelGroup
                orientation="vertical"
                id="rows"
                defaultLayout={loadSizes("rows")}
                onLayoutChanged={remember("rows")}
                className="min-h-0 flex-1"
              >
                <ResizablePanel id="content" className="min-h-0">
                  <ResizablePanelGroup
                    orientation="horizontal"
                    id="content-split"
                    onLayoutChanged={rememberRight}
                    className="h-full"
                  >
                    <ResizablePanel id="chat-editor-pane" minSize="30" className="min-w-0">
                      <ResizablePanelGroup
                        orientation="horizontal"
                        id="chat-editor"
                        defaultLayout={loadSizes("chat-editor")}
                        onLayoutChanged={remember("chat-editor")}
                        className="h-full"
                      >
                        <ResizablePanel id="main" minSize="30" className="min-w-0">
                          {mainCard ? (
                            <div className="h-full min-h-0 overflow-hidden bg-background">{main}</div>
                          ) : (
                            main
                          )}
                        </ResizablePanel>
                        <ResizableHandle withHandle className={cn(line, !showEditor && "hidden")} />
                        <ResizablePanel
                          id="editor"
                          panelRef={editorPanel}
                          collapsible
                          collapsedSize={0}
                          // The editor is what the mode is for, so it takes most of the row and the chat keeps a column.
                          defaultSize="68"
                          minSize="30"
                          className="min-w-0"
                        >
                          <div inert={!showEditor} className="h-full min-h-0 overflow-hidden bg-background">{editor}</div>
                        </ResizablePanel>
                      </ResizablePanelGroup>
                    </ResizablePanel>

                    <ResizableHandle withHandle className={cn(rightHandle, !showRight && "hidden")} />
                    <ResizablePanel
                      id="right"
                      panelRef={rightPanel}
                      collapsible
                      collapsedSize={0}
                      defaultSize={loadWidth(rightColumn)}
                      minSize={COLUMN_WIDTHS[rightColumn].min}
                      maxSize={COLUMN_WIDTHS[rightColumn].max}
                      groupResizeBehavior="preserve-pixel-size"
                      className="min-w-0"
                    >
                      <div inert={!showRight} className="h-full min-h-0 overflow-hidden bg-background">{right}</div>
                    </ResizablePanel>
                  </ResizablePanelGroup>
                </ResizablePanel>
                <ResizableHandle withHandle className={cn(line, !showTerminal && "hidden")} />
                <ResizablePanel
                  id="terminal"
                  panelRef={terminalPanel}
                  collapsible
                  collapsedSize={0}
                  defaultSize="30"
                  minSize="12"
                  className="min-h-0"
                >
                  <div inert={!showTerminal} className="h-full min-h-0 overflow-hidden bg-background">{bottom}</div>
                </ResizablePanel>
              </ResizablePanelGroup>
              {overlay}
            </div>
          </div>
        </ResizablePanel>
      </ResizablePanelGroup>
    </div>
  );
}
