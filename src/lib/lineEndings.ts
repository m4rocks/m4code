/**
 * Two versions of a file with their line endings brought in step, so comparing them shows the lines that changed. On
 * Windows a file is often CRLF on disk and LF in git, or an agent writes LF over CRLF, and then every line would differ.
 * Versions that differ in nothing but their endings come back as they are: the endings are the change.
 */
export function sameEndings<T extends string | null>(before: T, after: T): [T, T] {
  if (before === null || after === null || !(before.includes("\r\n") || after.includes("\r\n"))) return [before, after];
  const [old, now] = [before.replaceAll("\r\n", "\n"), after.replaceAll("\r\n", "\n")];
  return old === now ? [before, after] : [old as T, now as T];
}
