/** The last segment of a path, for a folder name or a worktree badge. */
export function lastPathSegment(path: string): string {
  const parts = path.split(/[\\/]+/).filter((part) => part.length > 0);
  return parts.length > 0 ? parts[parts.length - 1]! : path;
}
