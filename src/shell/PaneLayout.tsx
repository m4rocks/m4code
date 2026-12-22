import { useLayoutEffect, useRef, type ReactNode, type RefObject } from "react";
import type { Layout, LayoutChangedMeta, PanelImperativeHandle } from "react-resizable-panels";

import { useNarrow } from "@/hooks/useMediaQuery";
import { cn } from "@/lib/utils";
import { useTerminalOpen } from "@/terminal/tabs.logic";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@/ui/resizable";

import {
  COLUMN_WIDTHS,
  SPLIT_PANE_CONFIG,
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
 * The one pane layout of the app: one flat surface for the top bar, the conversation, the sidebar, and the universal
 * splitscreen pane (editor, GitHub, subagents, future side chats), separated by hairlines that double as resize
 * handles, and the right sidebar as a stack of cards on that surface.
 *
 * When a split pane is open, it sits beside the conversation in a splitscreen where the conversation keeps most of
 * the width, and the right context cards fold away until the split pane closes.
 *
 * The tree never changes shape. A hidden pane is collapsed to zero rather than left out of the tree, because
 * adding or removing a panel rebuilds the groups around it and React remounts everything inside them: the
 * conversation would lose its draft and its scroll position, and the editor its undo history. It also keeps the
 * terminal's xterms — and the shells behind them — alive while the pane is hidden.
 */

export interface PaneLayoutProps {
  left?: ReactNode;
  main?: ReactNode;
  /** The right column: the inspector's own stack of cards, so this slot is not a card itself. */
  right?: ReactNode;
  /** The universal splitscreen pane beside the conversation (editor, GitHub, subagent, side chat). */
  split?: ReactNode;
  /** A terminal under the conversation, opened from the top bar; each session opens and closes its own. */
  bottom?: ReactNode;
  /** The top bar: over everything right of the session list, which takes the window's full height. */
  top?: ReactNode;
  /** Drawn over everything under the top bar, as a side pane is when the window is too narrow for it. */
  overlay?: ReactNode;
  /** Stands in for the session list, under the top bar, while a wide pane has its room. */
  rail?: ReactNode;
  className?: string;
}

// Every pane is separated by tonal surface color or a gutter rather than a permanent 1px hairline. The separator's
// grab area stays invisible at rest and lights up faintly with its grip only while hovered or dragged.
const grip =
  "[&>div]:opacity-0 [&>div]:transition-opacity data-[separator=hover]:[&>div]:opacity-100 data-[separator=active]:[&>div]:opacity-100";
const edgeHandle = cn(
  "w-px bg-transparent transition-colors hover:bg-resize-handle-hover data-[separator=hover]:bg-resize-handle-hover data-[separator=active]:bg-resize-handle-hover",
  grip,
);
const verticalGutter = cn(
  "w-[6px] bg-transparent transition-colors data-[separator=hover]:bg-resize-handle-hover/40 data-[separator=active]:bg-resize-handle-hover/60",
  grip,
);
const horizontalGutter = cn(
  "h-[6px] w-full bg-transparent transition-colors data-[separator=hover]:bg-resize-handle-hover/40 data-[separator=active]:bg-resize-handle-hover/60",
  grip,
);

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
  left,
  main,
  right,
  split,
  bottom,
  top,
  overlay,
  rail,
  className,
}: PaneLayoutProps) {
  const narrow = useNarrow();
  const leftOpen = useShellLayout((state) => state.leftOpen);
  const rightOpen = useShellLayout((state) => state.rightOpen);
  const activeSplit = useShellLayout((state) => state.split);
  const terminalOpen = useTerminalOpen();

  const leftPanel = useRef<PanelImperativeHandle | null>(null);
  const rightPanel = useRef<PanelImperativeHandle | null>(null);
  const splitPanel = useRef<PanelImperativeHandle | null>(null);
  const terminalPanel = useRef<PanelImperativeHandle | null>(null);

  const splitActive = activeSplit !== null;
  const showLeft = !narrow && leftOpen && left != null && !hidesLeft(activeSplit);
  const showRight = !narrow && rightOpen && right != null && !splitActive;
  const showSplit = !narrow && splitActive && split != null;
  const showTerminal = terminalOpen && bottom != null;
  // A collapsed pane is still in the tree (see above), so it is made inert: Tab and screen readers skip what is hidden.
  // It and its separator are also `disabled`: the library offers a drag target at every edge between two panels,
  // hidden separator or not, so a hidden pane could otherwise be pulled open from the edge of the conversation.

  const leftExpanded = useRef(showLeft);
  const rightExpanded = useRef(showRight);
  const splitExpanded = useRef(showSplit);
  const terminalExpanded = useRef(showTerminal);

  const rememberColumns = (_layout: Layout, meta: LayoutChangedMeta) => {
    if (!meta.isUserInteraction) {
      if (!showLeft && !leftPanel.current?.isCollapsed()) leftPanel.current?.collapse();
      return;
    }
    if (showLeft) saveWidth("left", leftPanel.current?.getSize().inPixels ?? 0);
  };
  const rememberRight = (_layout: Layout, meta: LayoutChangedMeta) => {
    if (!meta.isUserInteraction) {
      if (!showRight && !rightPanel.current?.isCollapsed()) rightPanel.current?.collapse();
      return;
    }
    if (showRight) saveWidth("cards", rightPanel.current?.getSize().inPixels ?? 0);
  };
  const rememberSplit = (layout: Layout, meta: LayoutChangedMeta) => {
    if (!meta.isUserInteraction) {
      if (!showSplit && !splitPanel.current?.isCollapsed()) splitPanel.current?.collapse();
      return;
    }
    if (showSplit) saveSizes("chat-split", withoutCollapsed(layout));
  };
  const rememberRows = (layout: Layout, meta: LayoutChangedMeta) => {
    if (!meta.isUserInteraction) {
      if (!showTerminal && !terminalPanel.current?.isCollapsed()) terminalPanel.current?.collapse();
      return;
    }
    if (showTerminal) saveSizes("rows", withoutCollapsed(layout));
  };

  // Only the group whose own pane moved eases to its new width; nested groups (like the right cards when the left
  // sidebar toggles) keep instant layout so `preserve-pixel-size` never lags behind a CSS transition.
  const root = useRef<HTMLDivElement | null>(null);
  useGroupMotion(root, "columns", String(showLeft));
  useGroupMotion(root, "content-split", String(showRight));
  useGroupMotion(root, "chat-split", String(showSplit));
  useGroupMotion(root, "rows", String(showTerminal));

  // Default split share keeps the conversation larger than the split pane. Saved shares are applied via `defaultSize`
  // and on first expand instead of `defaultLayout` so a deferred initial measurement (e.g. macOS WKWebView starting at
  // 0px before first paint) never re-applies a non-zero saved layout over a collapsed pane.
  const defaultSplitPercent = String(SPLIT_PANE_CONFIG[activeSplit?.kind ?? "github"].defaultPercent);
  const savedPercent = (group: string, panelId: string, fallback: string): string => {
    const stored = loadSizes(group)?.[panelId];
    return typeof stored === "number" && Number.isFinite(stored) && stored > 0 ? String(stored) : fallback;
  };
  const initialSplitPercent = savedPercent("chat-split", "split", defaultSplitPercent);
  const initialTerminalPercent = savedPercent("rows", "terminal", "30");

  // Before paint, so a pane that starts closed never flashes open for a frame. Each pane syncs only on its own flag.
  // A pane that mounted collapsed (`defaultSize={0}`) has no remembered expanded size yet, so its first open resizes
  // to its default width/share instead of clamping to `minSize`.
  useLayoutEffect(() => {
    if (showLeft && !leftExpanded.current) {
      leftExpanded.current = true;
      leftPanel.current?.resize(loadWidth("left"));
    } else {
      syncPanel(leftPanel.current, showLeft);
    }
  }, [showLeft]);
  useLayoutEffect(() => {
    if (showRight && !rightExpanded.current) {
      rightExpanded.current = true;
      rightPanel.current?.resize(loadWidth("cards"));
    } else {
      syncPanel(rightPanel.current, showRight);
    }
  }, [showRight]);
  useLayoutEffect(() => {
    if (showSplit && !splitExpanded.current) {
      splitExpanded.current = true;
      splitPanel.current?.resize(savedPercent("chat-split", "split", defaultSplitPercent));
    } else {
      syncPanel(splitPanel.current, showSplit);
    }
  }, [showSplit, defaultSplitPercent]);
  useLayoutEffect(() => {
    if (showTerminal && !terminalExpanded.current) {
      terminalExpanded.current = true;
      terminalPanel.current?.resize(savedPercent("rows", "terminal", "30"));
    } else {
      syncPanel(terminalPanel.current, showTerminal);
    }
  }, [showTerminal]);

  return (
    <div ref={root} className={cn("flex min-h-0 flex-1 bg-background", className)}>
      <ResizablePanelGroup orientation="horizontal" id="columns" onLayoutChanged={rememberColumns} className="h-full">
        <ResizablePanel
          id="left"
          panelRef={leftPanel}
          disabled={!showLeft}
          collapsible
          collapsedSize="0%"
          defaultSize={showLeft ? loadWidth("left") : "0%"}
          minSize={COLUMN_WIDTHS.left.min}
          maxSize={COLUMN_WIDTHS.left.max}
          groupResizeBehavior="preserve-pixel-size"
          className="min-w-0"
        >
          <div inert={!showLeft} className="h-full min-h-0 overflow-hidden bg-sidebar">{left}</div>
        </ResizablePanel>
        <ResizableHandle withHandle disabled={!showLeft} className={cn(edgeHandle, !showLeft && "hidden")} />

        <ResizablePanel id="center" minSize="30" className="min-w-0">
          {/* The session list runs the window's full height; the top bar and everything under it sit beside it. */}
          <div className="flex h-full min-h-0 flex-col">
            {top}
            <div className="flex min-h-0 flex-1">
            {rail}
            <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
              <ResizablePanelGroup
                orientation="vertical"
                id="rows"
                onLayoutChanged={rememberRows}
                className="min-h-0 flex-1"
              >
                <ResizablePanel id="content" className="min-h-0">
                  <ResizablePanelGroup
                    orientation="horizontal"
                    id="content-split"
                    onLayoutChanged={rememberRight}
                    className="h-full"
                  >
                    <ResizablePanel id="chat-split-pane" minSize="30" className="min-w-0">
                      <ResizablePanelGroup
                        orientation="horizontal"
                        id="chat-split"
                        onLayoutChanged={rememberSplit}
                        className="h-full"
                      >
                        <ResizablePanel id="main" minSize="35" className="min-w-0">
                          <div className="h-full min-h-0 overflow-hidden bg-background">{main}</div>
                        </ResizablePanel>
                        <ResizableHandle withHandle disabled={!showSplit} className={cn(verticalGutter, !showSplit && "hidden")} />
                        <ResizablePanel
                          id="split"
                          panelRef={splitPanel}
                          disabled={!showSplit}
                          collapsible
                          collapsedSize="0%"
                          // Chat keeps most of the row; the split pane extends beside it like editor mode.
                          defaultSize={showSplit ? initialSplitPercent : "0%"}
                          minSize="28"
                          maxSize="65"
                          className="min-w-0"
                        >
                          <div inert={!showSplit} className="h-full min-h-0 overflow-hidden bg-background pr-[var(--panel-gap)] pb-[var(--panel-gap)]">{split}</div>
                        </ResizablePanel>
                      </ResizablePanelGroup>
                    </ResizablePanel>

                    <ResizableHandle withHandle disabled={!showRight} className={cn(verticalGutter, !showRight && "hidden")} />
                    <ResizablePanel
                      id="right"
                      panelRef={rightPanel}
                      disabled={!showRight}
                      collapsible
                      collapsedSize="0%"
                      defaultSize={showRight ? loadWidth("cards") : "0%"}
                      minSize={COLUMN_WIDTHS.cards.min}
                      maxSize={COLUMN_WIDTHS.cards.max}
                      groupResizeBehavior="preserve-pixel-size"
                      className="min-w-0"
                    >
                      <div inert={!showRight} className="h-full min-h-0 overflow-hidden bg-background">{right}</div>
                    </ResizablePanel>
                  </ResizablePanelGroup>
                </ResizablePanel>
                <ResizableHandle withHandle disabled={!showTerminal} className={cn(horizontalGutter, !showTerminal && "hidden")} />
                <ResizablePanel
                  id="terminal"
                  panelRef={terminalPanel}
                  disabled={!showTerminal}
                  collapsible
                  collapsedSize="0%"
                  defaultSize={showTerminal ? initialTerminalPercent : "0%"}
                  minSize="12"
                  className="min-h-0"
                >
                  <div inert={!showTerminal} className="h-full min-h-0 overflow-hidden bg-background px-[var(--panel-gap)] pb-[var(--panel-gap)]">{bottom}</div>
                </ResizablePanel>
              </ResizablePanelGroup>
              {overlay}
            </div>
            </div>
          </div>
        </ResizablePanel>
      </ResizablePanelGroup>
    </div>
  );
}
