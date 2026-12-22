import { useMemo, useState } from "react";

import { formatShortcut } from "./keybindings";
import { useCommands } from "./useCommands";
import { runCommand } from "./registry";
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandShortcut,
} from "@/ui/command";

/** Mod+Shift+P: everything the app registered, run by name. */
export function CommandPalette({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const commands = useCommands();
  const [query, setQuery] = useState("");

  const groups = useMemo(() => {
    const byGroup = new Map<string, typeof commands>();
    for (const command of commands) {
      const key = command.group ?? "Commands";
      const list = byGroup.get(key) ?? [];
      list.push(command);
      byGroup.set(key, list);
    }
    return [...byGroup.entries()];
  }, [commands]);

  return (
    <CommandDialog
      open={open}
      onOpenChange={(next) => {
        onOpenChange(next);
        if (!next) setQuery("");
      }}
      title="Commands"
      description="Run a command"
    >
      <CommandInput placeholder="Type a command…" value={query} onValueChange={setQuery} />
      <CommandList className="max-h-[min(420px,60dvh)]">
        <CommandEmpty>No command matches.</CommandEmpty>
        {groups.map(([group, list]) => (
          <CommandGroup key={group} heading={group}>
            {list.map((command) => (
              <CommandItem
                key={command.id}
                value={`${command.title} ${command.id}`}
                onSelect={() => {
                  onOpenChange(false);
                  runCommand(command.id);
                }}
              >
                <span className="truncate">{command.title}</span>
                {command.shortcut && <CommandShortcut>{formatShortcut(command.shortcut)}</CommandShortcut>}
              </CommandItem>
            ))}
          </CommandGroup>
        ))}
      </CommandList>
    </CommandDialog>
  );
}
