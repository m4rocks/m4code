// The protocol types: edited by hand, shared by the host and the client.

/**
 * A candidate import from `files[from]` whose target `files[to]` is in this snapshot.
 */
export type SourceImport = { from: number, to: number, line: number, specifier: string, };
