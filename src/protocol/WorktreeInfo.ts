// The protocol types: edited by hand, shared by the host and the client.
import type { WorktreeSession } from "./WorktreeSession";

/**
 * One working tree of a repository.
 */
export type WorktreeInfo = { folder: string, 
/**
 * "main checkout" for the main one, else the folder's name.
 */
label: string, branch: string | null, main: boolean, 
/**
 * The folder the list was asked about is in this tree.
 */
current: boolean, 
/**
 * Git lists it, but the folder is gone.
 */
missing: boolean, 
/**
 * m4code made it, so removing it may delete its merged branch too.
 */
createdByM4code: boolean, 
/**
 * The sessions (not closed) whose folder is this tree.
 */
sessions: Array<WorktreeSession>, };
