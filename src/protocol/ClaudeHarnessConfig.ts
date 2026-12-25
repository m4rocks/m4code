// The protocol types: edited by hand, shared by the host and the client.
import type { CostlySetting } from "./CostlySetting";

/**
 * Claude Code's own settings on the harness page.
 */
export type ClaudeHarnessConfig = { 
/**
 * New sessions start with Claude in Chrome (`chrome_default`).
 */
chrome: boolean, 
/**
 * The hidden-skills field: skill names separated by commas or spaces (`limits.skills_off`).
 */
hiddenSkills: string, 
/**
 * The `claude` CLI Settings pins (`claude_path`); `null` uses the one on the PATH.
 */
executable: string | null, 
/**
 * The `claude` CLI discovery finds right now: the field's placeholder, so an empty setting still says what runs.
 */
found: string | null, 
/**
 * Environment settings in m4code's or Claude Code's own settings that raise what a session costs.
 */
costly: Array<CostlySetting>, };
