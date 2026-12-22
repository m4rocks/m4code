/** What a command does beyond the files of the project, in the words an approval shows beside it. */
const EFFECTS: readonly [RegExp, string][] = [
  [/\bsudo\b/, "Runs as administrator"],
  [/\bgit\b[^|;&]*\bpush\b[^|;&]*\s(?:--force(?:-with-lease)?|-f)\b/, "Overwrites the remote branch"],
  [/\bgit\b[^|;&]*\bpush\b/, "Pushes to a remote"],
  [/\bgit\b[^|;&]*\b(?:reset\s+--hard|clean\s+-\w*f|checkout\s+--\s|restore\s)/, "Discards changes"],
  [/(?:^|[|;&]\s*|\s)(?:rm|rmdir|unlink|shred)\s/, "Deletes files"],
  [/\b(?:npm|pnpm|yarn|bun|cargo|gem)\s+publish\b|\bgh\s+release\s+create\b/, "Publishes a release"],
  [/\bgh\s+pr\s+merge\b/, "Merges a pull request"],
  [/\b(?:npm|pnpm|yarn|bun)\s+(?:i|install|add)\b|\b(?:pip3?|cargo|brew|gem|apt|apt-get)\s+install\b/, "Installs packages"],
  [/\b(?:curl|wget|ssh|scp|rsync)\s/, "Uses the network"],
];

/**
 * The effects worth a second look before a command is allowed. A hint, never a verdict: a command this does not
 * recognise shows nothing, which says nothing about it.
 */
export function commandEffects(command: string): string[] {
  const found = EFFECTS.filter(([pattern]) => pattern.test(command)).map(([, effect]) => effect);
  return found.includes("Overwrites the remote branch") ? found.filter((effect) => effect !== "Pushes to a remote") : found;
}
