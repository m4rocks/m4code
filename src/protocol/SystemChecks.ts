// The protocol types: edited by hand, shared by the host and the client.
import type { EditorChoice } from "./EditorChoice";
import type { TailscaleCheck } from "./TailscaleCheck";
import type { ToolCheck } from "./ToolCheck";

/**
 * Snapshot of local CLIs, editors, and Tailscale status returned by `platform.checks`.
 */
export type SystemChecks = { tools: Array<ToolCheck>, tailscale: TailscaleCheck, editors: Array<EditorChoice>, };
