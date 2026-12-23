// The protocol types: edited by hand, shared by the host and the client.

/**
 * A definition `files.symbols` found: a function, type or constant, where it is, and what kind it is.
 */
export type CodeSymbol = { name: string, 
/**
 * The keyword it was declared with: `fn`, `class`, `struct`, `interface`, `def`, …
 */
kind: string, 
/**
 * Relative to the root that was searched, with `/` separators.
 */
path: string, 
/**
 * 1-based.
 */
line: number, };
