import { useSelection } from "@/runtime/selection";
import { registerCommands } from "@/shell/commands/registry";
import { APP_SHORTCUTS } from "@/shell/commands/keybindings";

import { useFind } from "./useFind";

/**
 * Find in session, registered on import rather than on mount: the command opens the store, and the timeline draws the
 * bar when it is open, so the chord reaches find from the composer and from a chat that is not mounted yet.
 */
registerCommands([
  {
    id: "chat.find",
    title: "Find in session",
    group: "Sessions",
    shortcut: APP_SHORTCUTS.find,
    when: () => useSelection.getState().threadId !== null,
    run: () => useFind.getState().openFind(),
  },
]);
