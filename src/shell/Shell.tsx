import { useEffect, useState } from "react";

import { ChatView } from "@/chat/ChatView";
import { useFind } from "@/chat/find";
import { GithubView } from "@/github/GithubView";
import { EditorPane } from "@/editor/EditorPane";
import { useNarrow } from "@/hooks/useMediaQuery";
import { Home } from "@/home/Home";
import { currentRuntime } from "@/runtime/boot";
import { useSelection } from "@/runtime/selection";
// The side effect is the registration: the session commands answer to the keyboard whether or not the sidebar
// happens to be in the tree.
import "@/sessions/sessionCommands";
import { SettingsDialog } from "@/settings/SettingsDialog";
import { chooseTheme } from "@/settings/writer";
import { TerminalPane } from "@/terminal/TerminalPane";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/ui/sheet";

import { CommandPalette } from "./CommandPalette";
import { ConnectionBanner } from "./ConnectionBanner";
import { ContextPanel } from "./ContextPanel";
import { APP_SHORTCUTS, installKeybindings } from "./keybindings";
import { registerCommands } from "./commands";
import { useShellLayout } from "./layout";
import { PaneLayout } from "./PaneLayout";
import { useShellView } from "./view";
import { SessionsPanel } from "./SessionsPanel";
import { TopBar } from "./TopBar";

/** The window: top bar, connection state, the panes, the palette, and the sheets a narrow window uses instead. */
export function Shell() {
  const narrow = useNarrow();
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [sheet, setSheet] = useState<"left" | "right" | null>(null);
  const expanded = useShellLayout((state) => state.expanded);
  const threadId = useSelection((state) => state.threadId);
  const view = useShellView((state) => state.main);
  const github = view === "github";

  // The GitHub pane takes the inspector's room, so opening it has to show that column; closing the column leaves it.
  useEffect(() => {
    if (github) useShellLayout.getState().setRightOpen(true);
  }, [github]);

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
          run: () => useShellLayout.getState().toggleLeft(),
        },
        {
          id: "context.toggle",
          title: "Toggle context",
          group: "View",
          shortcut: APP_SHORTCUTS.context,
          run: () => useShellLayout.getState().toggleRight(),
        },
        {
          id: "chat.find",
          title: "Find in session",
          group: "Session",
          shortcut: APP_SHORTCUTS.find,
          when: () => useSelection.getState().threadId !== null,
          run: () => useFind.getState().openFind(),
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
          run: () => currentRuntime()?.connection.connect(),
        },
      ]),
    [],
  );

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <TopBar
        narrow={narrow}
        onOpenLeft={() => (narrow ? setSheet("left") : useShellLayout.getState().toggleLeft())}
        onOpenRight={() => (narrow ? setSheet("right") : useShellLayout.getState().toggleRight())}
      />
      <ConnectionBanner />
      <PaneLayout
        preset={expanded === "editor" ? "editor" : "default"}
        left={<SessionsPanel />}
        main={threadId ? <ChatView key={threadId} threadId={threadId} /> : <Home />}
        right={github ? <GithubView /> : <ContextPanel />}
        rightWide={github}
        editor={<EditorPane />}
        bottom={<TerminalPane />}
      />

      <Sheet open={narrow && sheet !== null} onOpenChange={(open) => setSheet(open ? sheet : null)}>
        <SheetContent
          side={sheet === "right" ? "right" : "left"}
          className="w-[300px] max-w-[85vw] gap-0 bg-sidebar p-0"
        >
          <SheetHeader className="sr-only">
            <SheetTitle>{sheet === "right" ? "Context" : "Sessions"}</SheetTitle>
          </SheetHeader>
          {sheet === "right" ? <ContextPanel /> : <SessionsPanel />}
        </SheetContent>
      </Sheet>

      <CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} />
      <SettingsDialog />
    </div>
  );
}
