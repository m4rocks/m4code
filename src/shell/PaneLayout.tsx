import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import type { Layout, LayoutChangedMeta, PanelImperativeHandle } from "react-resizable-panels";

import { useNarrow } from "@/hooks/useMediaQuery";
import { cn } from "@/lib/utils";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@/ui/resizable";

import { hidesLeft, loadSizes, saveSizes, syncPanel, useShellLayout, withoutCollapsed } from "./layout";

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
  /** A terminal under the conversation, opened from the top bar. */
  bottom?: ReactNode;
  /** The top bar: over everything right of the session list, which takes the window's full height. */
  top?: ReactNode;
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
  className,
}: PaneLayoutProps) {
  const narrow = useNarrow();
  const leftOpen = useShellLayout((state) => state.leftOpen);
  const rightOpen = useShellLayout((state) => state.rightOpen);
  const expanded = useShellLayout((state) => state.expanded);
  const terminalOpen = useShellLayout((state) => state.terminalOpen);

  const leftPanel = useRef<PanelImperativeHandle | null>(null);
  const rightPanel = useRef<PanelImperativeHandle | null>(null);
  const editorPanel = useRef<PanelImperativeHandle | null>(null);
  const terminalPanel = useRef<PanelImperativeHandle | null>(null);

  const showLeft = !narrow && leftOpen && left != null && !hidesLeft(expanded);
  const showRight = !narrow && rightOpen && right != null && preset !== "editor";
  const showEditor = !narrow && expanded === "editor" && editor != null && preset === "editor";
  const showTerminal = terminalOpen && bottom != null;
  // A collapsed pane is still in the tree (see above), so it is made inert: Tab and screen readers skip what is hidden.

  // The GitHub pane wants the old app's 560; leaving it gives the cards back the width they had, not a default.
  const wide = useRef(rightWide);
  const cardsWidth = useRef(272);
  useEffect(() => {
    if (wide.current === rightWide) return;
    wide.current = rightWide;
    const panel = rightPanel.current;
    if (panel === null) return;
    if (rightWide) {
      const width = panel.getSize().inPixels;
      if (width > 0) cardsWidth.current = width;
    }
    // A frame later, once the panel has taken the new limits: the cards' 440px maximum would clamp the GitHub pane,
    // and its 380px minimum the cards.
    const target = rightWide ? 560 : cardsWidth.current;
    const frame = requestAnimationFrame(() => rightPanel.current?.resize(target));
    return () => cancelAnimationFrame(frame);
  }, [rightWide]);

  // Before paint, so a pane that starts closed never flashes open for a frame.
  useLayoutEffect(() => {
    syncPanel(leftPanel.current, showLeft);
    syncPanel(rightPanel.current, showRight);
    syncPanel(editorPanel.current, showEditor);
    syncPanel(terminalPanel.current, showTerminal);
  });

  return (
    <div className={cn("flex min-h-0 flex-1 bg-background", className)}>
      <ResizablePanelGroup
        orientation="horizontal"
        id="columns"
        defaultLayout={loadSizes("columns")}
        onLayoutChanged={remember("columns")}
        className="h-full"
      >
        <ResizablePanel
          id="left"
          panelRef={leftPanel}
          collapsible
          collapsedSize={0}
          defaultSize={272}
          minSize={220}
          maxSize={420}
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
                  defaultLayout={loadSizes("content-split")}
                  onLayoutChanged={remember("content-split")}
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
                    defaultSize={rightWide ? 560 : 272}
                    minSize={rightWide ? 380 : 240}
                    maxSize={rightWide ? 720 : 440}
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
          </div>
        </ResizablePanel>
      </ResizablePanelGroup>
    </div>
  );
}
