import { useEffect, useState } from "react";

import { ChatView } from "@/chat/ChatView";
import { EditorPane } from "@/editor/EditorPane";
import { useNarrow } from "@/hooks/useMediaQuery";
import { Home } from "@/home/Home";
import { currentRuntime } from "@/runtime/boot";
import { useSelection } from "@/runtime/selection";
import { SettingsDialog } from "@/settings/SettingsDialog";
import { TerminalPane } from "@/terminal/TerminalPane";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/ui/sheet";

import { CommandPalette } from "./CommandPalette";
import { ConnectionBanner } from "./ConnectionBanner";
import { ContextPanel } from "./ContextPanel";
import { installKeybindings } from "./keybindings";
import { registerCommands } from "./commands";
import { useShellLayout } from "./layout";
import { PaneLayout } from "./PaneLayout";
import { SessionsPanel } from "./SessionsPanel";
import { TopBar } from "./TopBar";

function setTheme(theme: "system" | "dark" | "light"): void {
  document.documentElement.dataset.theme = theme;
}

/** The window: top bar, connection state, the panes, the palette, and the sheets a narrow window uses instead. */
export function Shell() {
  const narrow = useNarrow();
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [sheet, setSheet] = useState<"left" | "right" | null>(null);
  const editorOpen = useShellLayout((state) => state.editorOpen);
  const threadId = useSelection((state) => state.threadId);

  useEffect(() => installKeybindings(), []);

  useEffect(
    () =>
      registerCommands([
        {
          id: "palette.open",
          title: "Command palette",
          group: "General",
          shortcut: "mod+k",
          run: () => setPaletteOpen(true),
        },
        {
          id: "sessions.toggle",
          title: "Toggle sessions",
          group: "View",
          shortcut: "mod+b",
          run: () => useShellLayout.getState().toggleLeft(),
        },
        {
          id: "context.toggle",
          title: "Toggle context",
          group: "View",
          shortcut: "mod+alt+b",
          run: () => useShellLayout.getState().toggleRight(),
        },
        {
          id: "editor.toggle",
          title: "Toggle editor",
          group: "View",
          shortcut: "mod+e",
          run: () => useShellLayout.getState().toggleEditor(),
        },
        {
          id: "terminal.toggle",
          title: "Toggle terminal",
          group: "View",
          shortcut: "mod+j",
          run: () => useShellLayout.getState().toggleTerminal(),
        },
        { id: "theme.dark", title: "Use the dark theme", group: "Appearance", run: () => setTheme("dark") },
        { id: "theme.light", title: "Use the light theme", group: "Appearance", run: () => setTheme("light") },
        {
          id: "theme.system",
          title: "Follow the system theme",
          group: "Appearance",
          run: () => setTheme("system"),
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
    <div className="flex h-full min-h-0 flex-col bg-window">
      <TopBar
        narrow={narrow}
        onOpenLeft={() => (narrow ? setSheet("left") : useShellLayout.getState().toggleLeft())}
        onOpenRight={() => (narrow ? setSheet("right") : useShellLayout.getState().toggleRight())}
      />
      <ConnectionBanner />
      <div className="min-h-0 flex-1">
        <PaneLayout
          preset={editorOpen ? "editor" : "default"}
          left={<SessionsPanel />}
          main={threadId ? <ChatView key={threadId} threadId={threadId} /> : <Home />}
          right={<ContextPanel />}
          editor={<EditorPane />}
          bottom={<TerminalPane />}
        />
      </div>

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
