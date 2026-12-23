// The protocol types: edited by hand, shared by the host and the client.

/**
 * A part of the project a model named and the scan confirmed: it owns at least one file.
 */
export type Component = { 
/**
 * A slug that stays the same when the project is mapped again, so references to it survive.
 */
id: string, name: string, purpose: string, 
/**
 * Index into `components`.
 */
parent: number | null, 
/**
 * A model has broken it down; its children, if any, follow it.
 */
explored: boolean, 
/**
 * The user named it; mapping again keeps its name and files.
 */
pinned: boolean, };
