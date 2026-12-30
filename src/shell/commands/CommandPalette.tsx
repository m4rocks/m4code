import { useMemo, useState, useSyncExternalStore } from "react";

import { HarnessLogo } from "@/components/HarnessLogo";
import { useSelection } from "@/runtime/selection";
import { useAppStore } from "@/runtime/store";
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandShortcut,
} from "@/ui/command";

import { displayShortcut, formatShortcut } from "./keybindings";
import { paletteSessions, sortedGroups } from "./palette.logic";
import { commandList, runCommand, subscribeCommands } from "./registry";

/** Mod+Shift+P: the sessions to go to, those waiting on the user first, then everything the app registered. */
export function CommandPalette({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const commands = useSyncExternalStore(subscribeCommands, commandList);
  const threads = useAppStore((state) => state.threads);
  const projects = useAppStore((state) => state.projects);
  const current = useSelection((state) => state.threadId);
  const [query, setQuery] = useState("");

  const groups = useMemo(() => sortedGroups(commands), [commands]);
  // Untyped, a handful to jump to; typed, every open session is a candidate.
  const sessions = useMemo(
    () => (open ? paletteSessions(Object.values(threads), current, query.trim() === "" ? 4 : null) : []),
    [open, threads, current, query],
  );

  return (
    <CommandDialog
      open={open}
      onOpenChange={(next) => {
        onOpenChange(next);
        if (!next) setQuery("");
      }}
      title="Commands"
      description="Go to a session or run a command"
    >
      <CommandInput placeholder="Go to a session or run a command…" value={query} onValueChange={setQuery} />
      <CommandList className="max-h-[min(420px,60dvh)]">
        <CommandEmpty>Nothing matches.</CommandEmpty>
        {sessions.length > 0 && (
          <CommandGroup heading="Go to session">
            {sessions.map((thread) => (
              <CommandItem
                key={thread.id}
                value={`${thread.title} ${thread.id}`}
                onSelect={() => {
                  onOpenChange(false);
                  useSelection.getState().select(thread.id);
                }}
              >
                <HarnessLogo harness={thread.harness} className="size-3.5 shrink-0" />
                <span className="truncate">{thread.title}</span>
                <span className="ml-auto flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
                  {thread.status === "needsYou" ? <span className="text-info">Needs you</span> : thread.status === "limited" ? <span className="text-warning">At limit</span> : null}
                  {projects.find((project) => project.id === thread.projectId)?.name}
                </span>
              </CommandItem>
            ))}
          </CommandGroup>
        )}
        {groups.map(([group, list]) => (
          <CommandGroup key={group} heading={group}>
            {list.map((command) => {
              const shortcut = displayShortcut(command);
              return (
                <CommandItem
                  key={command.id}
                  value={`${command.title} ${command.id}`}
                  onSelect={() => {
                    onOpenChange(false);
                    runCommand(command.id);
                  }}
                >
                  <span className="truncate">{command.title}</span>
                  {shortcut && <CommandShortcut>{formatShortcut(shortcut)}</CommandShortcut>}
                </CommandItem>
              );
            })}
          </CommandGroup>
        ))}
      </CommandList>
    </CommandDialog>
  );
}
