import { lazy, Suspense, useEffect, useRef, useState } from "react";

import { ChatView } from "@/chat/ChatView";
import { ContextPanel } from "@/context/ContextPanel";
import { Home } from "@/home/Home";
import { useNarrow, useWindowMinWidth } from "@/hooks/useMediaQuery";
import { useVisualViewport } from "@/hooks/useVisualViewport";
import { cn } from "@/lib/utils";
import { currentRuntime } from "@/runtime/boot";
import { useSelection } from "@/runtime/selection";
// The side effects are the registrations: these commands answer to the keyboard whether or not the pane they belong
// to happens to be in the tree.
import "@/chat/find/commands";
import "@/editor/editorCommands";
import "@/sessions/sessionCommands";
import { SessionsPanel } from "@/sessions/SessionsPanel";
import { SettingsDialog } from "@/settings/SettingsDialog";
import { chooseTheme } from "@/settings/writer";
import { allTabs, toggleTerminal, useTerminalOpen, useTerminals } from "@/terminal/tabs.logic";

import { CommandPalette } from "./commands/CommandPalette";
import { APP_SHORTCUTS, installKeybindings } from "./commands/keybindings";
import { registerCommands } from "./commands/registry";
import { ConnectionBanner } from "./ConnectionBanner";
import { CHAT_MIN_WIDTH, hidesLeft, loadWidth, splitMinWidth, useShellLayout } from "./layout";
import { PaneLayout } from "./PaneLayout";
import { RightOverlay } from "./RightOverlay";
import { SplitPaneRoot } from "./SplitPane";
import { TopBar } from "./TopBar";
import { useMobileNavigation, type MobilePage } from "./useMobileNavigation";

const TerminalPane = lazy(() => import("@/terminal/TerminalPane").then((m) => ({ default: m.TerminalPane })));

/**
 * The window: top bar, connection state, the desktop panes, the palette, and on mobile a two-page flow (`sessions` →
 * `thread`) that keeps the conversation mounted underneath so drafts survive navigation.
 *
 * Both the right context column and the universal splitscreen pane (editor, GitHub, subagents, future side chats)
 * dock beside the conversation while it keeps its minimum width; past that, on a phone too, they open over it
 * instead (`RightOverlay`).
 */
export function Shell() {
  const narrow = useNarrow();
  const viewport = useVisualViewport(narrow);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const split = useShellLayout((state) => state.split);
  const threadId = useSelection((state) => state.threadId);

  const [mobilePage, setMobilePage] = useState<MobilePage>(() => (threadId === null ? "sessions" : "thread"));
  const narrowRef = useRef(narrow);
  useEffect(() => {
    narrowRef.current = narrow;
  }, [narrow]);

  // Whether each pane fits beside the conversation right now; a pane that does not opens over it.
  // Checking thresholds instead of pixel width avoids re-rendering the entire shell on every resize frame.
  const leftOpen = useShellLayout((state) => state.leftOpen);
  // The pane mounts once this session's terminal opens or any session holds a shell, and stays: it keeps every
  // session's shells.
  const terminalOpen = useTerminalOpen();
  const hasTerminalTabs = useTerminals((state) => allTabs(state).length > 0);
  const leftWidth = !narrow && leftOpen && !hidesLeft(split) ? loadWidth("left") : 0;
  // The right column never coexists with `split`, so measure it against the left sidebar's unhidden width.
  const rightMinWidth = (!narrow && leftOpen ? loadWidth("left") : 0) + loadWidth("cards") + CHAT_MIN_WIDTH;
  const rightFits = useWindowMinWidth(rightMinWidth) && !narrow;
  const splitFits = useWindowMinWidth(leftWidth + splitMinWidth(split) + CHAT_MIN_WIDTH) && !narrow;
  // The code editor is hidden on mobile viewports; keep GitHub and subagent overlays available.
  const splitActive = split !== null && !(narrow && split.kind === "editor");

  // Mount the terminal lazily on first open and keep it alive afterward so shells persist.
  const [terminalMounted, setTerminalMounted] = useState(terminalOpen || hasTerminalTabs);
  if ((terminalOpen || hasTerminalTabs) && !terminalMounted) setTerminalMounted(true);

  // Opened over the conversation only on request, so shrinking the window never drops the cards over the chat.
  const [overlayOpen, setOverlayOpen] = useState(false);
  // Once the column fits again it docks, and an overlay left open must not come back the next time it stops fitting.
  // Opening a split pane from the context overlay also dismisses the context overlay so closing the split returns to chat.
  const [fitsBefore, setFitsBefore] = useState(rightFits);
  if (fitsBefore !== rightFits) {
    setFitsBefore(rightFits);
    if (rightFits) setOverlayOpen(false);
  }
  const [splitBefore, setSplitBefore] = useState(splitActive);
  if (splitBefore !== splitActive) {
    setSplitBefore(splitActive);
    if (splitActive) setOverlayOpen(false);
  }
  const rightFitsRef = useRef(rightFits);
  useEffect(() => {
    rightFitsRef.current = rightFits;
  }, [rightFits]);
  const toggleRight = () => {
    if (useShellLayout.getState().split !== null) {
      useShellLayout.getState().toggleRight();
      if (!rightFitsRef.current) setOverlayOpen(true);
      return;
    }
    if (rightFitsRef.current) useShellLayout.getState().toggleRight();
    else setOverlayOpen((open) => !open);
  };

  // Selecting a different thread (e.g. "Ask agent" from GitHub or a command) lands on the thread page on mobile.
  const prevThreadId = useRef(threadId);
  useEffect(() => {
    if (prevThreadId.current === threadId) return;
    prevThreadId.current = threadId;
    if (narrowRef.current && threadId !== null) setMobilePage("thread");
  }, [threadId]);

  useEffect(() => installKeybindings(), []);

  useEffect(
    () =>
      registerCommands([
        {
          id: "palette.open",
          title: "Command palette",
          group: "General",
          shortcut: APP_SHORTCUTS.palette,
          run: () => setPaletteOpen(true),
        },
        {
          id: "sessions.toggle",
          title: "Toggle sessions",
          group: "View",
          shortcut: APP_SHORTCUTS.sessions,
          run: () => {
            if (narrowRef.current) setMobilePage((page) => (page === "sessions" ? "thread" : "sessions"));
            else useShellLayout.getState().toggleLeft();
          },
        },
        {
          id: "context.toggle",
          title: "Toggle context",
          group: "View",
          shortcut: APP_SHORTCUTS.context,
          run: () => {
            if (useShellLayout.getState().split !== null) {
              useShellLayout.getState().toggleRight();
              if (!rightFitsRef.current) setOverlayOpen(true);
              return;
            }
            if (rightFitsRef.current) useShellLayout.getState().toggleRight();
            else setOverlayOpen((open) => !open);
          },
        },
        {
          id: "editor.toggle",
          title: "Toggle editor",
          group: "View",
          shortcut: APP_SHORTCUTS.editor,
          run: () => {
            if (!narrowRef.current) useShellLayout.getState().toggleSplit({ kind: "editor" });
          },
        },
        {
          id: "terminal.toggle",
          title: "Toggle terminal",
          group: "View",
          shortcut: APP_SHORTCUTS.terminal,
          run: toggleTerminal,
        },
        { id: "theme.dark", title: "Use the dark theme", group: "Appearance", run: () => chooseTheme("dark") },
        { id: "theme.light", title: "Use the light theme", group: "Appearance", run: () => chooseTheme("light") },
        {
          id: "theme.system",
          title: "Follow the system theme",
          group: "Appearance",
          run: () => chooseTheme("system"),
        },
        {
          id: "connection.reconnect",
          title: "Reconnect to the host",
          group: "Host",
          run: () => currentRuntime()?.reconnectAll(),
        },
      ]),
    [],
  );

  const hideThread = narrow && mobilePage !== "thread";
  const hasMobileOverlay = narrow && ((splitActive && !splitFits) || (!splitActive && !rightFits && overlayOpen));
  const closeMobileOverlay = () => {
    if (splitActive && !splitFits) useShellLayout.getState().closeSplit();
    else setOverlayOpen(false);
  };
  const { goToSessions, dismissOverlay } = useMobileNavigation({
    narrow,
    mobilePage,
    setMobilePage,
    hasOverlay: hasMobileOverlay,
    closeOverlay: closeMobileOverlay,
  });

  const splitNode = <SplitPaneRoot />;
  const terminalNode = terminalMounted ? (
    <Suspense fallback={null}>
      <TerminalPane />
    </Suspense>
  ) : null;
  const overlay =
    splitActive && !splitFits ? (
      <RightOverlay size="full" onClose={dismissOverlay}>
        {splitNode}
      </RightOverlay>
    ) : !splitActive && !rightFits && overlayOpen ? (
      <RightOverlay size="cards" onClose={dismissOverlay}>
        <ContextPanel />
      </RightOverlay>
    ) : null;

  return (
    <div
      className={cn(
        "flex h-full min-h-0 flex-col bg-background",
        narrow && viewport.height !== null ? "fixed inset-x-0 top-0" : "relative",
      )}
      style={{
        ...(narrow && viewport.height !== null ? { height: `${viewport.height}px` } : undefined),
        ...(narrow && viewport.offsetTop > 0 ? { transform: `translateY(${viewport.offsetTop}px)` } : undefined),
        paddingTop: "env(safe-area-inset-top)",
        paddingBottom: narrow && viewport.keyboardOpen ? "0px" : "env(safe-area-inset-bottom)",
        paddingLeft: "env(safe-area-inset-left)",
        paddingRight: "env(safe-area-inset-right)",
      }}
    >
      {/* Kept mounted on mobile so drafts, scroll position and running terminals survive switching pages. It keeps its
          size under the sessions page rather than `display: none`: a panel group measured at zero defers its layout and
          later lays out from its default sizes, dropping the collapses made meanwhile, so the desktop sidebar came
          back beside the conversation. */}
      <div className="relative flex min-h-0 flex-1 flex-col">
        <div inert={hideThread} className={cn("flex min-h-0 flex-1 flex-col", hideThread && "invisible")}>
          <PaneLayout
            top={
              <>
                <TopBar
                  narrow={narrow}
                  onOpenLeft={() => (narrow ? goToSessions() : useShellLayout.getState().toggleLeft())}
                  onOpenRight={toggleRight}
                />
                <ConnectionBanner />
              </>
            }
            left={<SessionsPanel />}
            main={threadId ? <ChatView key={threadId} threadId={threadId} /> : <Home />}
            right={rightFits ? <ContextPanel /> : null}
            split={splitFits ? splitNode : null}
            overlay={overlay}
            bottom={terminalNode}
          />
        </div>

        {narrow && mobilePage === "sessions" ? (
          <div className="absolute inset-0 z-10 flex min-h-0 flex-col bg-background">
            <ConnectionBanner />
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
              <SessionsPanel onOpenSession={() => setMobilePage("thread")} />
            </div>
          </div>
        ) : null}
      </div>

      <CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} />
      <SettingsDialog />
    </div>
  );
}
