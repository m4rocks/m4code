// The protocol types: edited by hand, shared by the host and the client.
import type { GithubReaction } from "./GithubReaction";

export type GithubComment = { id: string, author: string, 
/**
 * `OWNER` / `MEMBER` / `COLLABORATOR` / `CONTRIBUTOR` / ...
 */
assoc: string, body: string, created: number, edited: boolean, canEdit: boolean, canDelete: boolean, reactions: Array<GithubReaction>, };
