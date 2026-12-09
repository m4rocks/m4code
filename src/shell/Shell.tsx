import { useEffect, useState } from "react";

import { cn } from "@/lib/utils";

import { ChatView } from "@/chat/ChatView";
import { GithubView } from "@/github/GithubView";
import { EditorPane } from "@/editor/EditorPane";
import { useNarrow } from "@/hooks/useMediaQuery";
import { Home } from "@/home/Home";
import { currentRuntime } from "@/runtime/boot";
import { useSelection } from "@/runtime/selection";
// The side effects are the registrations: these commands answer to the keyboard whether or not the pane they belong
// to happens to be in the tree.
import "@/chat/commands";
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
      <PaneLayout
        top={
          <>
            <TopBar
              narrow={narrow}
              onOpenLeft={() => (narrow ? setSheet("left") : useShellLayout.getState().toggleLeft())}
              onOpenRight={() => (narrow ? setSheet("right") : useShellLayout.getState().toggleRight())}
            />
            <ConnectionBanner />
          </>
        }
        preset={expanded === "editor" ? "editor" : "default"}
        left={<SessionsPanel />}
        main={threadId ? <ChatView key={threadId} threadId={threadId} /> : <Home />}
        right={
          // The cards stay mounted under the GitHub pane, so coming back finds them as they were rather than loading
          // again row by row.
          <>
            <div className={cn("h-full", github && "hidden")}>
              <ContextPanel />
            </div>
            {github ? <GithubView /> : null}
          </>
        }
        rightWide={github}
        editor={<EditorPane />}
        bottom={<TerminalPane />}
      />

      {/* The GitHub pane takes the sheet itself: it has no room in the thin right column of a narrow window. */}
      <Sheet
        open={narrow && (github || sheet !== null)}
        onOpenChange={(open) => {
          if (open) return;
          setSheet(null);
          if (github) useShellView.getState().closeGithub();
        }}
      >
        <SheetContent
          side={github || sheet === "right" ? "right" : "left"}
          className={cn("max-w-[85vw] gap-0 bg-sidebar p-0", github ? "w-[min(560px,92vw)]" : "w-[300px]")}
        >
          <SheetHeader className="sr-only">
            <SheetTitle>{github ? "GitHub" : sheet === "right" ? "Context" : "Sessions"}</SheetTitle>
          </SheetHeader>
          {github ? <GithubView /> : sheet === "right" ? <ContextPanel /> : <SessionsPanel />}
        </SheetContent>
      </Sheet>

      <CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} />
      <SettingsDialog />
    </div>
  );
}
