import type { ReactNode } from "react";

import { useNarrow } from "@/hooks/useMediaQuery";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@/ui/resizable";

import { loadSizes, saveSizes, useShellLayout } from "./layout";

/**
 * The one pane layout of the app: left sidebar, chat, right sidebar, editor, terminal, floating as cards on the
 * window background with `--panel-gap` gutters and `--radius` corners.
 *
 * `preset="editor"` keeps chat and gives it an editor beside it, and minimises the right sidebar (D54). Panels are
 * slots: the timeline, composer, editor and terminal arrive through these props.
 */

export type PanePreset = "default" | "editor";

export interface PaneLayoutProps {
  preset?: PanePreset;
  left?: ReactNode;
  main?: ReactNode;
  right?: ReactNode;
  editor?: ReactNode;
  /** A terminal under the conversation, opened from the top bar. */
  bottom?: ReactNode;
  className?: string;
}

const gutter = "w-[var(--panel-gap)] bg-transparent";

export function PaneLayout({
  preset = "default",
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
  const terminalOpen = useShellLayout((state) => state.terminalOpen);

  // A narrow window shows the sidebars as sheets instead; the pane hides behind them.
  const showLeft = !narrow && left != null && leftOpen;
  const showRight = !narrow && right != null && rightOpen && preset !== "editor";
  const showEditor = !narrow && editor != null && preset === "editor";
  const showBottom = bottom != null && terminalOpen;

  const center = showEditor ? (
    <ResizablePanelGroup
      orientation="horizontal"
      id="chat-editor"
      defaultLayout={loadSizes("chat-editor")}
      onLayoutChanged={(layout) => saveSizes("chat-editor", layout)}
      className="h-full"
    >
      <ResizablePanel id="main" minSize="30" className="min-w-0">
        <div className="h-full min-h-0 overflow-hidden rounded-lg">{main}</div>
      </ResizablePanel>
      <ResizableHandle className={gutter} />
      <ResizablePanel id="editor" defaultSize="45" minSize="20" className="min-w-0">
        <div className="h-full min-h-0 overflow-hidden rounded-lg">{editor}</div>
      </ResizablePanel>
    </ResizablePanelGroup>
  ) : (
    <div className="h-full min-h-0 overflow-hidden rounded-lg">{main}</div>
  );

  const columns = (
    <ResizablePanelGroup
      orientation="horizontal"
      id={preset === "editor" ? "cols-editor" : "cols-default"}
      defaultLayout={loadSizes(preset === "editor" ? "cols-editor" : "cols-default")}
      onLayoutChanged={(layout) => saveSizes(preset === "editor" ? "cols-editor" : "cols-default", layout)}
      className="h-full"
    >
      {showLeft && (
        <>
          <ResizablePanel
            id="left"
            defaultSize={280}
            minSize={220}
            maxSize={420}
            className="min-w-0"
          >
            <div className="panel h-full min-h-0 overflow-hidden">{left}</div>
          </ResizablePanel>
          <ResizableHandle className={gutter} />
        </>
      )}
      <ResizablePanel id="center" minSize="30" className="min-w-0">
        <div className="panel h-full min-h-0 overflow-hidden">{center}</div>
      </ResizablePanel>
      {showRight && (
        <>
          <ResizableHandle className={gutter} />
          <ResizablePanel id="right" defaultSize={300} minSize={240} maxSize={420} className="min-w-0">
            <div className="panel h-full min-h-0 overflow-hidden">{right}</div>
          </ResizablePanel>
        </>
      )}
    </ResizablePanelGroup>
  );

  return (
    <div className={className ?? "flex h-full min-h-0 flex-col"} style={{ padding: "var(--panel-gap)" }}>
      {showBottom ? (
        <ResizablePanelGroup
          orientation="vertical"
          id="rows"
          defaultLayout={loadSizes("rows")}
          onLayoutChanged={(layout) => saveSizes("rows", layout)}
          className="min-h-0"
        >
          <ResizablePanel id="content" className="min-h-0">
            {columns}
          </ResizablePanel>
          <ResizableHandle className="h-[var(--panel-gap)] bg-transparent" />
          <ResizablePanel id="terminal" defaultSize="30" minSize="12" className="min-h-0">
            <div className="panel h-full min-h-0 overflow-hidden">{bottom}</div>
          </ResizablePanel>
        </ResizablePanelGroup>
      ) : (
        columns
      )}
    </div>
  );
}
