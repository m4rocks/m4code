import { useEffect, useRef, useState } from "react";

import { ChatView } from "@/chat/ChatView";
import { EditorPane } from "@/editor/EditorPane";
import { GithubView } from "@/github/GithubView";
import { Home } from "@/home/Home";
import { useNarrow, useWindowWidth } from "@/hooks/useMediaQuery";
import { cn } from "@/lib/utils";
import { currentRuntime } from "@/runtime/boot";
import { useSelection } from "@/runtime/selection";
// The side effects are the registrations: these commands answer to the keyboard whether or not the pane they belong
// to happens to be in the tree.
import "@/chat/commands";
import "@/sessions/sessionCommands";
import { SettingsDialog } from "@/settings/SettingsDialog";
import { chooseTheme } from "@/settings/writer";
import { TerminalPane } from "@/terminal/TerminalPane";

import { CommandPalette } from "./CommandPalette";
import { ConnectionBanner } from "./ConnectionBanner";
import { ContextPanel } from "./ContextPanel";
import { registerCommands } from "./commands";
import { APP_SHORTCUTS, installKeybindings } from "./keybindings";
import { EDITOR_MIN_WIDTH, fitsBeside, hidesLeft, loadWidth, useShellLayout } from "./layout";
import { PaneLayout } from "./PaneLayout";
import { RightOverlay } from "./RightOverlay";
import { SessionsPanel } from "./SessionsPanel";
import { TopBar } from "./TopBar";
import { useShellView } from "./view";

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
  const width = useWindowWidth();
  const leftOpen = useShellLayout((state) => state.leftOpen);
  const leftWidth = !narrow && leftOpen && !hidesLeft(expanded) ? loadWidth("left") : 0;
  const rightFits = !narrow && fitsBeside(width, leftWidth, loadWidth(github ? "github" : "cards"));
  const editorFits = !narrow && fitsBeside(width, 0, EDITOR_MIN_WIDTH);
  const editing = expanded === "editor";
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
          run: () => useShellLayout.getState().toggleTerminal(),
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
      {github ? <GithubView /> : null}
    </>
  );
  const overlay =
    editing && !editorFits ? (
      <RightOverlay size="full" onClose={() => useShellLayout.getState().closeExpanded()}>
        <EditorPane />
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
    <div className="flex h-full min-h-0 flex-col bg-background">
      {/* Kept mounted on mobile so drafts, scroll position and running terminals survive switching pages. */}
      <div inert={hideThread} className={cn("flex min-h-0 flex-1 flex-col", hideThread && "hidden")}>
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
          editor={editorFits ? <EditorPane /> : null}
          overlay={overlay}
          bottom={<TerminalPane />}
        />
      </div>

      {narrow && mobilePage === "sessions" ? (
        <div className="flex h-full min-h-0 flex-1 flex-col bg-background">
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
