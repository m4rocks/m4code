/** Takes query parameters off the address bar once they are read, so neither a reload nor the history has them again. */
export function dropSearchParams(names: readonly string[]): void {
  const url = new URL(location.href);
  for (const name of names) url.searchParams.delete(name);
  history.replaceState(history.state, "", `${url.pathname}${url.search}${url.hash}`);
}
