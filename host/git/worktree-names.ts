/** The names of worktrees. */

/** The name becomes a folder and a branch, so it is refused rather than rewritten when it holds anything else. Why it
 * is refused, or null. */
export function checkName(name: string): string | null {
  if (name === "") return "Give the worktree a name.";
  // A leading dash would be read as an option, and git refuses it in a branch name too.
  if (/^[A-Za-z0-9_][A-Za-z0-9_-]*$/.test(name)) return null;
  return "Use letters, digits, - and _ in a worktree name, and don't start with -.";
}

const ADJECTIVES = [
  "bright", "calm", "eager", "gentle", "happy", "keen", "lively", "mellow", "nimble", "proud", "quick", "quiet", "steady", "swift", "tidy", "warm",
] as const;
const ANIMALS = [
  "badger", "crane", "falcon", "fox", "heron", "lynx", "marten", "otter", "owl", "panda", "robin", "seal", "stoat", "swan", "wolf", "wren",
] as const;

/** A two-word name such as `bright-fox`, picked by `seed` and moved on until `taken` is false. */
export function generateName(seed: bigint, taken: (name: string) => boolean): string {
  const combinations = ADJECTIVES.length * ANIMALS.length;
  const start = Number(seed % BigInt(combinations));
  for (let step = 0; step < combinations; step++) {
    const pick = (start + step) % combinations;
    const name = `${ADJECTIVES[Math.floor(pick / ANIMALS.length)]}-${ANIMALS[pick % ANIMALS.length]}`;
    if (!taken(name)) return name;
  }
  // Every one of the 256 names is in use: a numbered one is not among them.
  return `worktree-${start}`;
}
