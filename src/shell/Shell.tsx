import { lazy, Suspense, useEffect, useRef, useState } from "react";

import { ChatView } from "@/chat/ChatView";
import { Home } from "@/home/Home";
import { useNarrow, useWindowMinWidth } from "@/hooks/useMediaQuery";
import { cn } from "@/lib/utils";
import { currentRuntime } from "@/runtime/boot";
import { useSelection } from "@/runtime/selection";
// The side effects are the registrations: these commands answer to the keyboard whether or not the pane they belong
// to happens to be in the tree.
import "@/chat/find/commands";
import "@/editor/editorCommands";
import "@/sessions/sessionCommands";
import { SettingsDialog } from "@/settings/SettingsDialog";
import { chooseTheme } from "@/settings/writer";
import { allTabs, toggleTerminal, useTerminalOpen, useTerminals } from "@/terminal/tabs.logic";

import { CommandPalette } from "./commands/CommandPalette";
import { ConnectionBanner } from "./ConnectionBanner";
import { ContextPanel } from "@/context/ContextPanel";
import { registerCommands } from "./commands/registry";
import { APP_SHORTCUTS, installKeybindings } from "./commands/keybindings";
import { CHAT_MIN_WIDTH, EDITOR_MIN_WIDTH, hidesLeft, loadWidth, useShellLayout } from "./layout";
import { PaneLayout } from "./PaneLayout";
import { RightOverlay } from "./RightOverlay";
import { SessionsPanel } from "@/sessions/SessionsPanel";
import { TopBar } from "./TopBar";
import { useShellView } from "./view";

// Heavy off-screen panes code-split out of the initial bundle and mount on first use.
const EditorPane = lazy(() => import("@/editor/EditorPane").then((m) => ({ default: m.EditorPane })));
const GithubView = lazy(() => import("@/github/GithubView").then((m) => ({ default: m.GithubView })));
const TerminalPane = lazy(() => import("@/terminal/TerminalPane").then((m) => ({ default: m.TerminalPane })));

type MobilePage = "sessions" | "thread";

/**
 * The window: top bar, connection state, the desktop panes, the palette, and on mobile a two-page flow (`sessions` →
 * `thread`) that keeps the conversation mounted underneath so drafts survive navigation.
 *
 * The right column (the cards or the GitHub pane) and the editor sit beside the conversation while it keeps its
 * minimum width beside them; past that, on a phone too, they open over it instead (`RightOverlay`).
 */
export function Shell() {
  const narrow = useNarrow();
  const [paletteOpen, setPaletteOpen] = useState(false);
  const expanded = useShellLayout((state) => state.expanded);
  const threadId = useSelection((state) => state.threadId);
  const view = useShellView((state) => state.main);
  const github = view === "github";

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
  const leftWidth = !narrow && leftOpen && !hidesLeft(expanded) ? loadWidth("left") : 0;
  const rightMinWidth = leftWidth + loadWidth(github ? "github" : "cards") + CHAT_MIN_WIDTH;
  const rightFits = useWindowMinWidth(rightMinWidth) && !narrow;
  const editorFits = useWindowMinWidth(EDITOR_MIN_WIDTH + CHAT_MIN_WIDTH) && !narrow;
  const editing = expanded === "editor";
  // Mount heavy panes lazily on first open and keep them alive afterward so tabs, undo history, and shells persist.
  const [editorMounted, setEditorMounted] = useState(editing);
  if (editing && !editorMounted) setEditorMounted(true);
  const [terminalMounted, setTerminalMounted] = useState(terminalOpen || hasTerminalTabs);
  if ((terminalOpen || hasTerminalTabs) && !terminalMounted) setTerminalMounted(true);
  // Opened over the conversation only on request, so shrinking the window never drops the cards over the chat.
  const [overlayOpen, setOverlayOpen] = useState(false);
  // Once the column fits again it docks, and an overlay left open must not come back the next time it stops fitting.
  const [fitsBefore, setFitsBefore] = useState(rightFits);
  if (fitsBefore !== rightFits) {
    setFitsBefore(rightFits);
    if (rightFits) setOverlayOpen(false);
  }
  const rightFitsRef = useRef(rightFits);
  useEffect(() => {
    rightFitsRef.current = rightFits;
  }, [rightFits]);
  const toggleRight = () => {
    if (rightFitsRef.current) useShellLayout.getState().toggleRight();
    else setOverlayOpen((open) => !open);
  };

  // The GitHub pane takes the inspector's room, so opening it shows that column, beside the chat or over it.
  useEffect(() => {
    if (!github) return;
    if (rightFitsRef.current) useShellLayout.getState().setRightOpen(true);
    else setOverlayOpen(true);
  }, [github]);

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
            if (rightFitsRef.current) useShellLayout.getState().toggleRight();
            else setOverlayOpen((open) => !open);
          },
        },
        {
          id: "editor.toggle",
          title: "Toggle editor",
          group: "View",
          shortcut: APP_SHORTCUTS.editor,
          run: () => useShellLayout.getState().toggleExpanded("editor"),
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

  const rightContent = (
    // The cards stay mounted under the GitHub pane, so coming back finds them as they were rather than loading again
    // row by row.
    <>
      <div className={cn("h-full", github && "hidden")}>
        <ContextPanel />
      </div>
      {github ? (
        <Suspense fallback={null}>
          <GithubView />
        </Suspense>
      ) : null}
    </>
  );
  const editorNode = editorMounted ? (
    <Suspense fallback={null}>
      <EditorPane />
    </Suspense>
  ) : null;
  const terminalNode = terminalMounted ? (
    <Suspense fallback={null}>
      <TerminalPane />
    </Suspense>
  ) : null;
  const overlay =
    editing && !editorFits ? (
      <RightOverlay size="full" onClose={() => useShellLayout.getState().closeExpanded()}>
        {editorNode}
      </RightOverlay>
    ) : !editing && !rightFits && overlayOpen ? (
      <RightOverlay
        size={github ? "github" : "cards"}
        // Closing the GitHub pane's overlay closes the pane, so opening GitHub again shows it again.
        onClose={() => {
          setOverlayOpen(false);
          if (github) useShellView.getState().closeGithub();
        }}
      >
        {rightContent}
      </RightOverlay>
    ) : null;

  return (
    <div className="relative flex h-full min-h-0 flex-col bg-background">
      {/* Kept mounted on mobile so drafts, scroll position and running terminals survive switching pages. It keeps its
          size under the sessions page rather than `display: none`: a panel group measured at zero defers its layout and
          later lays out from its default sizes, dropping the collapses made meanwhile, so the desktop sidebar came
          back beside the conversation. */}
      <div inert={hideThread} className={cn("flex min-h-0 flex-1 flex-col", hideThread && "invisible")}>
        <PaneLayout
          top={
            <>
              <TopBar
                narrow={narrow}
                onOpenLeft={() => (narrow ? setMobilePage("sessions") : useShellLayout.getState().toggleLeft())}
                onOpenRight={toggleRight}
              />
              <ConnectionBanner />
            </>
          }
          preset={expanded === "editor" ? "editor" : "default"}
          left={<SessionsPanel />}
          main={threadId ? <ChatView key={threadId} threadId={threadId} /> : <Home />}
          right={rightFits ? rightContent : null}
          rightWide={github}
          editor={editorFits ? editorNode : null}
          overlay={overlay}
          bottom={terminalNode}
        />
      </div>

      {narrow && mobilePage === "sessions" ? (
        <div className="absolute inset-0 z-10 flex min-h-0 flex-col bg-background">
          <ConnectionBanner />
          <div className="min-h-0 flex-1">
            <SessionsPanel onOpenSession={() => setMobilePage("thread")} />
          </div>
        </div>
      ) : null}

      <CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} />
      <SettingsDialog />
    </div>
  );
}
