// The protocol types: edited by hand, shared by the host and the client.
import type { ArchitectureJob } from "./ArchitectureJob";
import type { Component } from "./Component";
import type { SourceImport } from "./SourceImport";
import type { SourceSymbol } from "./SourceSymbol";

/**
 * Saved source indexed for the architecture pane. Paths use project-relative forward slashes,
 * are sorted, and are sent once: symbols and imports refer to them by index into `files`.
 */
export type Architecture = { files: Array<string>, symbols: Array<SourceSymbol>, imports: Array<SourceImport>, 
/**
 * A cap or the walk limit cut the scan short.
 */
truncated: boolean, 
/**
 * Files passed over: links, non-text, too large or unreadable.
 */
skipped: number, 
/**
 * The project's named components, parents before their children. Empty until a model has mapped the project.
 */
components: Array<Component>, 
/**
 * For each of `files`, the deepest component that owns it, by index into `components`; `null` is unassigned.
 * Every component owns a subset of its parent's files, so the tree partitions the files at every level.
 */
owners: Array<number | null>, 
/**
 * Groups the sessions of one repository, its worktrees included; `architecture` events name it.
 */
project: string, 
/**
 * The mapping running for this project, so a pane opened mid-run shows it.
 */
job: ArchitectureJob | null, };
