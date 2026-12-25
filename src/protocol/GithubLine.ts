// The protocol types: edited by hand, shared by the host and the client.
import type { GithubLineKind } from "./GithubLineKind";

export type GithubLine = { kind: GithubLineKind, old: number | null, new: number | null, text: string, };
