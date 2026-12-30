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
 * The one pane layout of the app: the session list and the right sidebar sit on the window's ground, and between them a
 * rounded sheet holds the top bar, the conversation, the universal splitscreen pane (editor, GitHub, subagents, future
 * side chats) and the terminal. The gaps between panes double as resize handles. On a phone the sheet is the window.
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
  /** The right column, on the ground beside the sheet. */
  right?: ReactNode;
  /** The universal splitscreen pane beside the conversation (editor, GitHub, subagent, side chat). */
  split?: ReactNode;
  /** A terminal under the conversation, opened from the top bar; each session opens and closes its own. */
  bottom?: ReactNode;
  /** The top bar: over everything right of the session list, which takes the window's full height. */
  top?: ReactNode;
  /** The strip over the right column: the window's top edge there, which drags it and may hold its buttons. */
  rightTop?: ReactNode;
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
  // No width of its own, so the open session's row meets the sheet; the line it lights up is drawn over the seam.
  "z-10 w-0 bg-transparent after:w-px after:transition-colors data-[separator=hover]:after:bg-resize-handle-hover data-[separator=active]:after:bg-resize-handle-hover",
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
  rightTop,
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
  // On a phone the terminal covers the conversation instead of sharing its height. Its panel stays collapsed and only
  // its content is laid over the rows, so the conversation keeps its size and scroll, and the shells stay mounted.
  const coverTerminal = narrow && terminalOpen && bottom != null;
  const showTerminal = !narrow && terminalOpen && bottom != null;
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
      if (!showRight && !rightPanel.current?.isCollapsed()) rightPanel.current?.collapse();
      return;
    }
    if (showLeft) saveWidth("left", leftPanel.current?.getSize().inPixels ?? 0);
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

  // Only the group whose own pane moved eases to its new width; nested groups keep instant layout so
  // `preserve-pixel-size` never lags behind a CSS transition.
  const root = useRef<HTMLDivElement | null>(null);
  useGroupMotion(root, "columns", `${showLeft} ${showRight}`);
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
    <div ref={root} className={cn("flex min-h-0 flex-1", narrow ? "bg-background" : "bg-sidebar", className)}>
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
          {/* The rail takes the list's place at once, so the list fades rather than end in a row that meets no sheet. */}
          <div inert={!showLeft} className={cn("h-full min-h-0 overflow-hidden", rail != null && "opacity-0 transition-opacity duration-100")}>{left}</div>
        </ResizablePanel>
        <ResizableHandle withHandle disabled={!showLeft} className={cn(edgeHandle, !showLeft && "hidden")} />

        <ResizablePanel id="center" minSize="30" className="min-w-0">
          {/* The session list runs the window's full height; the sheet beside it holds the top bar and everything under
              it. The gutter around the sheet is the window's edge, so it drags the window too. On the left it comes once
              the list has closed: sooner, the open session's row would part from the sheet while still in view. */}
          <div data-drag-region className={cn("flex h-full min-h-0", !narrow && "py-[var(--panel-gap)]", !narrow && !showRight && "pr-[var(--panel-gap)]", !narrow && !showLeft && rail == null && "pl-[var(--panel-gap)] transition-[padding-left] delay-[180ms] duration-[80ms] motion-reduce:transition-none")}>
            {rail == null ? null : <div className="-my-[var(--panel-gap)] flex min-h-0">{rail}</div>}
            <div className={cn("flex min-h-0 min-w-0 flex-1 flex-col bg-background", !narrow && "overflow-hidden rounded-[var(--sheet-radius)]", showRight && "rounded-r-none")}>
            {top}
            <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
              <ResizablePanelGroup
                orientation="vertical"
                id="rows"
                onLayoutChanged={rememberRows}
                className="min-h-0 flex-1"
              >
                <ResizablePanel id="content" className="min-h-0" inert={coverTerminal || Boolean(overlay)}>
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
                  <div
                    inert={!showTerminal && !coverTerminal}
                    className={cn(
                      "min-h-0 overflow-hidden bg-background",
                      coverTerminal ? "absolute inset-0 z-20" : "h-full px-[var(--panel-gap)] pb-[var(--panel-gap)]",
                    )}
                  >
                    {bottom}
                  </div>
                </ResizablePanel>
              </ResizablePanelGroup>
              {overlay}
            </div>
            </div>
          </div>
        </ResizablePanel>

        <ResizableHandle withHandle disabled={!showRight} className={cn(edgeHandle, !showRight && "hidden")} />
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
          {/* The conversation's sheet runs on under the right column, so the two share one ground and one gutter. */}
          <div inert={!showRight} data-drag-region className="h-full min-h-0 overflow-hidden py-[var(--panel-gap)] pr-[var(--panel-gap)]">
            <div className="flex h-full min-h-0 flex-col overflow-hidden rounded-r-[var(--sheet-radius)] bg-background">
              {rightTop}
              <div className="min-h-0 flex-1">{right}</div>
            </div>
          </div>
        </ResizablePanel>
      </ResizablePanelGroup>
    </div>
  );
}
