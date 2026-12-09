import { useSelection } from "@/runtime/selection";
import { registerCommands } from "@/shell/commands";
import { APP_SHORTCUTS } from "@/shell/keybindings";

import { useFind } from "./find";

/**
 * Find in session, registered on import rather than on mount: the command opens the store, and the timeline draws the
 * bar when it is open, so the chord reaches find from the composer and from a chat that is not mounted yet.
 */
registerCommands([
  {
    id: "chat.find",
    title: "Find in session",
    group: "Session",
    shortcut: APP_SHORTCUTS.find,
    when: () => useSelection.getState().threadId !== null,
    run: () => useFind.getState().openFind(),
  },
]);
