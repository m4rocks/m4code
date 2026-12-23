// The protocol types: edited by hand, shared by the host and the client.
import type { GitFile } from "./GitFile";

export type GitStatus = { branch: string | null, upstream: string | null, ahead: number, behind: number, files: Array<GitFile>, };
