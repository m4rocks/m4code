// The protocol types: edited by hand, shared by the host and the client.

/**
 * A definition in `files[file]`. Line numbers start at one.
 */
export type SourceSymbol = { file: number, line: number, name: string, kind: string, };
