import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import type { Layout, LayoutChangedMeta, PanelImperativeHandle } from "react-resizable-panels";

import { useNarrow } from "@/hooks/useMediaQuery";
import { cn } from "@/lib/utils";
import { useTerminalOpen } from "@/terminal/tabs.logic";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@/ui/resizable";

import {
  CHAT_MIN_WIDTH,
  COLUMN_WIDTHS,
  RAIL_WIDTH,
  SPLIT_PANE_CONFIG,
  loadSizes,
  loadWidth,
  saveSizes,
  saveWidth,
  splitRailAction,
  syncPanel,
  useShellLayout,
  withoutCollapsed,
} from "./layout";
import { usePaneMotion } from "./paneMotion";

/**
 * The one pane layout of the app: the session list and the right sidebar sit on the window's ground, and between them a
 * rounded sheet holds the top bar, the conversation, the universal splitscreen pane (editor, GitHub, subagents, future
 * side chats) and the terminal. The gaps between panes double as resize handles. On a phone the sheet is the window.
 *
 * When a split pane is open, it sits beside the conversation, and the right context cards fold away until it closes.
 * The session list folds into its rail while the conversation would otherwise drop below its minimum width.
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
  /** Stands in for the session list while a split pane leaves no room for it. */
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

  const root = useRef<HTMLDivElement | null>(null);
  const leftPanel = useRef<PanelImperativeHandle | null>(null);
  const mainPanel = useRef<PanelImperativeHandle | null>(null);
  const rightPanel = useRef<PanelImperativeHandle | null>(null);
  const splitPanel = useRef<PanelImperativeHandle | null>(null);
  const terminalPanel = useRef<PanelImperativeHandle | null>(null);
  const previousLeftWidth = useRef(0);
  const leftGrowthHold = useRef(0);
  const railFrame = useRef<number | null>(null);
  const railWait = useRef<number | null>(null);

  const splitActive = activeSplit !== null;
  const showLeft = !narrow && leftOpen && left != null && rail == null;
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

  /**
   * Fold the session list into its rail when the conversation reaches its minimum beside a split pane, and open it
   * again once the conversation still has room with the full list. Runs on panel resizes, including drags. Widening
   * the session list itself must not fold it, so a growing left panel skips the collapse.
   */
  const evaluateSplitRail = () => {
    const state = useShellLayout.getState();
    const pane = state.split;
    if (narrow || !showSplit || pane === null || !state.leftOpen) {
      previousLeftWidth.current = 0;
      leftGrowthHold.current = 0;
      if (state.splitRail) state.setSplitRail(false);
      return;
    }
    const mainWidth = mainPanel.current?.getSize().inPixels ?? 0;
    const splitWidth = splitPanel.current?.getSize().inPixels ?? 0;
    if (mainWidth <= 0 || splitWidth <= 0) {
      previousLeftWidth.current = 0;
      leftGrowthHold.current = 0;
      if (state.splitRail) state.setSplitRail(false);
      return;
    }
    const railShown = leftPanel.current?.isCollapsed() ?? false;
    const leftWidth = leftPanel.current?.getSize().inPixels ?? 0;
    const leftGrew =
      !railShown && previousLeftWidth.current > 0 && leftWidth > previousLeftWidth.current + 0.5;
    previousLeftWidth.current = leftWidth;
    const action = splitRailAction({
      mainWidth,
      splitWidth,
      railShown,
      leftWidth: loadWidth("left"),
    });
    if (action === "collapse") {
      if (railShown) {
        leftGrowthHold.current = 0;
        state.setSplitRail(true);
      } else if (leftGrew) {
        // A layout settle can emit more resizes right after the left panel grows, so hold the skip through them.
        leftGrowthHold.current = 2;
      } else if (leftGrowthHold.current > 0) {
        leftGrowthHold.current -= 1;
      } else {
        state.setSplitRail(true);
      }
    } else if (action === "expand") {
      leftGrowthHold.current = 0;
      state.setSplitRail(false);
    } else {
      leftGrowthHold.current = 0;
    }
  };

  const motion = usePaneMotion(root, {
    state: `${showLeft} ${showRight} ${showSplit} ${showTerminal} ${rail != null}`,
    railShown: rail != null,
    enabled: !narrow,
    settled: evaluateSplitRail,
  });

  // Panel resizes arrive inside the library's ResizeObserver; folding the rail changes panel sizes again, so wait for
  // the next frame instead of completing a ResizeObserver loop. Wait for pane motion to settle too, so mid-animation
  // widths never fold the list while the right column is still moving out of the way.
  const cancelSplitRailCheck = () => {
    if (railFrame.current !== null) cancelAnimationFrame(railFrame.current);
    if (railWait.current !== null) window.clearTimeout(railWait.current);
    railFrame.current = null;
    railWait.current = null;
  };
  const scheduleSplitRailCheck = () => {
    if (railFrame.current !== null || railWait.current !== null) return;
    railFrame.current = requestAnimationFrame(() => {
      railFrame.current = null;
      if (motion.moving()) {
        railWait.current = window.setTimeout(() => {
          railWait.current = null;
          scheduleSplitRailCheck();
        }, 50);
        return;
      }
      evaluateSplitRail();
    });
  };

  useEffect(() => {
    if (!showSplit) return;
    scheduleSplitRailCheck();
    // The initial check needs the settled panel sizes after the split opens or the list folds and reopens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showSplit, showLeft]);

  useEffect(() => {
    if (showSplit) return;
    cancelSplitRailCheck();
    previousLeftWidth.current = 0;
    leftGrowthHold.current = 0;
    if (useShellLayout.getState().splitRail) useShellLayout.getState().setSplitRail(false);
  }, [showSplit]);

  useEffect(() => cancelSplitRailCheck, []);

  // Saved shares are applied via `defaultSize`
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
  useLayoutEffect(() => {
    previousLeftWidth.current = showSplit && showLeft ? (leftPanel.current?.getSize().inPixels ?? 0) : 0;
    leftGrowthHold.current = 0;
  }, [showSplit, showLeft]);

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
          {/* Held by the edge it shares with the sheet, so a list that closes slides out with it. */}
          <div inert={!showLeft} className="flex h-full min-h-0 justify-end overflow-hidden">
            <div data-pane-content className="h-full w-full shrink-0">{left}</div>
          </div>
        </ResizablePanel>
        <ResizableHandle withHandle disabled={!showLeft} className={cn(edgeHandle, !showLeft && "hidden")} />

        {/* Not clipped: the rail slides in from over the closing list. */}
        <ResizablePanel id="center" minSize="30" className="min-w-0" style={{ overflow: "visible" }}>
          {/* The session list runs the window's full height; the sheet beside it holds the top bar and everything under
              it. The gutter around the sheet is the window's edge, so it drags the window too. Beside a column
              it comes once that column has closed: sooner, the two would part while still in view. */}
          <div data-drag-region className={cn("flex h-full min-h-0", !narrow && "py-[var(--panel-gap)]", !narrow && !showRight && "pr-[var(--panel-gap)]", !narrow && !showLeft && rail == null && "pl-[var(--panel-gap)]", "transition-[padding-left,padding-right] duration-[80ms] motion-reduce:transition-none")}
            style={{ transitionDelay: `${showLeft || rail != null ? 0 : 180}ms, ${showRight ? 0 : 180}ms` }}>
            {/* Stays in the tree at no width, so a fold cut short can be picked up from where it was (`usePaneMotion`). */}
            <div data-pane-rail className="-my-[var(--panel-gap)] flex min-h-0 shrink-0 justify-end" style={{ width: rail == null ? 0 : RAIL_WIDTH }}>
              {rail == null ? null : <div className="flex min-h-0">{rail}</div>}
            </div>
            <div className={cn("flex min-h-0 min-w-0 flex-1 flex-col bg-background", !narrow && "overflow-hidden rounded-[var(--sheet-radius)]", "transition-[border-radius] duration-[80ms] motion-reduce:transition-none", showRight ? "rounded-r-none" : "delay-[180ms]")}>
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
                    <ResizablePanel
                      id="main"
                      panelRef={mainPanel}
                      minSize={showSplit ? CHAT_MIN_WIDTH : "35"}
                      onResize={scheduleSplitRailCheck}
                      className="min-w-0"
                    >
                      <div className="h-full min-h-0 overflow-hidden bg-background">{main}</div>
                    </ResizablePanel>
                    <ResizableHandle withHandle disabled={!showSplit} className={cn(verticalGutter, !showSplit && "hidden")} />
                    <ResizablePanel
                      id="split"
                      panelRef={splitPanel}
                      disabled={!showSplit}
                      collapsible
                      collapsedSize="0%"
                      defaultSize={showSplit ? initialSplitPercent : "0%"}
                      minSize="28"
                      maxSize="65"
                      onResize={scheduleSplitRailCheck}
                      className="min-w-0"
                    >
                      <div inert={!showSplit} className="h-full min-h-0 overflow-hidden bg-background">
                        <div data-pane-content className="h-full w-full pr-[var(--panel-gap)] pb-[var(--panel-gap)]">{split}</div>
                      </div>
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
                      coverTerminal ? "absolute inset-0 z-20" : "h-full",
                    )}
                  >
                    <div data-pane-content className={cn("h-full", !coverTerminal && "px-[var(--panel-gap)] pb-[var(--panel-gap)]")}>{bottom}</div>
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
          <div inert={!showRight} data-drag-region className="h-full min-h-0 overflow-hidden">
            <div data-pane-content className="h-full w-full py-[var(--panel-gap)] pr-[var(--panel-gap)]">
              <div className="flex h-full min-h-0 flex-col overflow-hidden rounded-r-[var(--sheet-radius)] bg-background">
                {rightTop}
                <div className="min-h-0 flex-1">{right}</div>
              </div>
            </div>
          </div>
        </ResizablePanel>
      </ResizablePanelGroup>
    </div>
  );
}
