import { useSyncExternalStore } from "react";

import { commandList, subscribeCommands, type Command } from "./registry";

/** The registry as React state. */
export function useCommands(): Command[] {
  return useSyncExternalStore(subscribeCommands, commandList, commandList);
}
