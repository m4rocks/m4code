import { useLayoutEffect, useRef, type ReactNode } from "react";
import type { Layout, LayoutChangedMeta, PanelImperativeHandle } from "react-resizable-panels";

import { useNarrow } from "@/hooks/useMediaQuery";
import { cn } from "@/lib/utils";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@/ui/resizable";

import { hidesLeft, loadSizes, saveSizes, syncPanel, useShellLayout, withoutCollapsed } from "./layout";

/**
 * The one pane layout of the app: left sidebar, chat, right sidebar, editor, terminal, flush on one surface and
 * separated by hairlines that double as resize handles.
 *
 * The sidebar is a full-height column, so its hairline runs from the window's top edge down; the header (`top`)
 * belongs to the main column beside it. `preset="editor"` keeps chat and gives it an editor beside it, and
 * minimises the right sidebar (D54). Panels are slots: the timeline, composer, editor and terminal arrive through
 * these props.
 *
 * The tree never changes shape. A hidden pane is collapsed to zero rather than left out of the tree, because
 * adding or removing a panel rebuilds the groups around it and React remounts everything inside them: the
 * conversation would lose its draft and its scroll position, and the editor its undo history. It also keeps the
 * terminal's xterms — and the shells behind them — alive while the pane is hidden.
 */

export type PanePreset = "default" | "editor";

export interface PaneLayoutProps {
  preset?: PanePreset;
  /** The header strip over the main column: the title bar, and the banner under it. */
  top?: ReactNode;
  /** What fills the left column's top strip, beside the window controls: nothing, or a drag region. */
  sidebarTop?: ReactNode;
  left?: ReactNode;
  main?: ReactNode;
  right?: ReactNode;
  editor?: ReactNode;
  /** A terminal under the conversation, opened from the top bar. */
  bottom?: ReactNode;
  className?: string;
}

const line = "bg-border transition-colors hover:bg-resize-handle-hover data-[separator=active]:bg-resize-handle-hover";

/** Sizes are remembered from a drag the user made, never from a toggle: a toggle is not a size. */
function rememberRows(layout: Layout, meta: LayoutChangedMeta): void {
  if (meta.isUserInteraction) saveSizes("rows", withoutCollapsed(layout));
}

function rememberColumns(layout: Layout, meta: LayoutChangedMeta): void {
  if (meta.isUserInteraction) saveSizes("columns", withoutCollapsed(layout));
}

function rememberChatEditor(layout: Layout, meta: LayoutChangedMeta): void {
  if (meta.isUserInteraction) saveSizes("chat-editor", withoutCollapsed(layout));
}

function rememberContentSplit(layout: Layout, meta: LayoutChangedMeta): void {
  if (meta.isUserInteraction) saveSizes("content-split", withoutCollapsed(layout));
}

export function PaneLayout({
  preset = "default",
  top,
  sidebarTop,
  left,
  main,
  right,
  editor,
  bottom,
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

  // A narrow window shows the sidebars as sheets instead, an expanded mode can take the left sidebar's room, and
  // editor mode hands the right sidebar's room to the editor.
  const showLeft = !narrow && leftOpen && left != null && !hidesLeft(expanded);
  const showRight = !narrow && rightOpen && right != null && preset !== "editor";
  const showEditor = !narrow && expanded === "editor" && editor != null && preset === "editor";
  const showTerminal = terminalOpen && bottom != null;

  // Before paint, so a pane that starts closed never flashes open for a frame.
  useLayoutEffect(() => {
    syncPanel(leftPanel.current, showLeft);
    syncPanel(rightPanel.current, showRight);
    syncPanel(editorPanel.current, showEditor);
    syncPanel(terminalPanel.current, showTerminal);
  });

  return (
    <div className={className ?? "flex h-full min-h-0 flex-col"}>
      <ResizablePanelGroup
        orientation="horizontal"
        id="columns"
        defaultLayout={loadSizes("columns")}
        onLayoutChanged={rememberColumns}
        className="h-full"
      >
        <ResizablePanel
          id="left"
          panelRef={leftPanel}
          collapsible
          collapsedSize={0}
          defaultSize={280}
          minSize={220}
          maxSize={420}
          className="min-w-0"
        >
          <div className="flex h-full min-h-0 flex-col overflow-hidden bg-sidebar">
            <div className="shrink-0" style={{ height: "var(--topbar-h)" }}>
              {sidebarTop}
            </div>
            <div className="min-h-0 flex-1 overflow-hidden">{left}</div>
          </div>
        </ResizablePanel>
        <ResizableHandle className={cn(line, !showLeft && "hidden")} />

        <ResizablePanel id="center" minSize="30" className="min-w-0">
          <div className="flex h-full min-h-0 flex-col">
            {top}
            <ResizablePanelGroup
              orientation="vertical"
              id="rows"
              defaultLayout={loadSizes("rows")}
              onLayoutChanged={rememberRows}
              className="min-h-0 flex-1"
            >
              <ResizablePanel id="content" className="min-h-0">
                <ResizablePanelGroup
                  orientation="horizontal"
                  id="content-split"
                  defaultLayout={loadSizes("content-split")}
                  onLayoutChanged={rememberContentSplit}
                  className="h-full"
                >
                  <ResizablePanel id="chat-editor-pane" minSize="30" className="min-w-0">
                    <ResizablePanelGroup
                      orientation="horizontal"
                      id="chat-editor"
                      defaultLayout={loadSizes("chat-editor")}
                      onLayoutChanged={rememberChatEditor}
                      className="h-full"
                    >
                      <ResizablePanel id="main" minSize="30" className="min-w-0">
                        <div className="h-full min-h-0 overflow-hidden bg-background">{main}</div>
                      </ResizablePanel>
                      <ResizableHandle className={cn(line, !showEditor && "hidden")} />
                      <ResizablePanel
                        id="editor"
                        panelRef={editorPanel}
                        collapsible
                        collapsedSize={0}
                        defaultSize="45"
                        minSize="20"
                        className="min-w-0"
                      >
                        <div className="h-full min-h-0 overflow-hidden bg-background">{editor}</div>
                      </ResizablePanel>
                    </ResizablePanelGroup>
                  </ResizablePanel>

                  <ResizableHandle className={cn(line, !showRight && "hidden")} />
                  <ResizablePanel
                    id="right"
                    panelRef={rightPanel}
                    collapsible
                    collapsedSize={0}
                    defaultSize={300}
                    minSize={240}
                    maxSize={420}
                    className="min-w-0"
                  >
                    <div className="h-full min-h-0 overflow-hidden bg-sidebar">{right}</div>
                  </ResizablePanel>
                </ResizablePanelGroup>
              </ResizablePanel>

              <ResizableHandle className={cn(line, !showTerminal && "hidden")} />
              <ResizablePanel
                id="terminal"
                panelRef={terminalPanel}
                collapsible
                collapsedSize={0}
                defaultSize="30"
                minSize="12"
                className="min-h-0"
              >
                <div className="h-full min-h-0 overflow-hidden bg-background">{bottom}</div>
              </ResizablePanel>
            </ResizablePanelGroup>
          </div>
        </ResizablePanel>
      </ResizablePanelGroup>
    </div>
  );
}
