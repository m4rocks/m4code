/**
 * The command registry. Panels register what they can do (`registerCommand`), the palette lists it, and the
 * global keybinding helper runs it by its `shortcut`. Registering is idempotent per id and returns an
 * unregister function for the effect that added it.
 */

export interface Command {
  id: string;
  title: string;
  /** Groups the palette. */
  group?: string;
  /** A combo this helper understands, such as `mod+k` or `mod+shift+p`. */
  shortcut?: string;
  /** When the shortcut applies; otherwise the key goes to whatever has focus. The palette still lists the command. */
  when?: () => boolean;
  run: () => void;
}

const registry = new Map<string, Command>();
const listeners = new Set<() => void>();
let snapshot: Command[] = [];

function publish(): void {
  snapshot = [...registry.values()];
  for (const listener of listeners) listener();
}

export function registerCommand(command: Command): () => void {
  registry.set(command.id, command);
  publish();
  return () => {
    registry.delete(command.id);
    publish();
  };
}

/** Registers many at once; returns one unregister for all of them. */
export function registerCommands(commands: Command[]): () => void {
  const offs = commands.map(registerCommand);
  return () => {
    for (const off of offs) off();
  };
}

/** The stable snapshot `useSyncExternalStore` needs. */
export function commandList(): Command[] {
  return snapshot;
}

export function subscribeCommands(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function findCommand(id: string): Command | undefined {
  return registry.get(id);
}

export function runCommand(id: string): void {
  const command = registry.get(id);
  if (!command) return;
  try {
    command.run();
  } catch (error) {
    console.error(`command ${id} failed`, error);
  }
}

export function runShortcut(shortcut: string): void {
  const command = snapshot.find((candidate) => candidate.shortcut === shortcut);
  if (command) runCommand(command.id);
}
