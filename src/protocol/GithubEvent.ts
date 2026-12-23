// The protocol types: edited by hand, shared by the host and the client.
import type { GithubLabel } from "./GithubLabel";

export type GithubEvent = { actor: string, 
/**
 * A sentence the pane shows as it is: "added", "closed this", ...
 */
what: string, label: GithubLabel | null, created: number, };
