/** The Vibe settings m4code turns off in every `vibe-acp` it launches, as `VIBE_*` environment overrides on top of
 * the user's config.toml. Vibe reads its environment per process, so the user's own config and CLI sessions are
 * untouched. */
import type { Environment } from "../adapter.ts";

/**
 * m4code titles its threads itself, so Vibe's own background title calls would only duplicate them; those calls do
 * run under vibe-acp. The update-check override is inert under ACP today (verified against 3.2.9: the setting is
 * only projected to clients, and no ACP client exists to run a check) but is kept so a future server-side check is
 * covered. The variable names follow Vibe's environment layer: `VIBE_` plus the field name, `__` between nested
 * groups.
 */
export const LAUNCH_ENV: Environment = [
  ["VIBE_SESSION_LOGGING__GENERATE_TITLES", "false"],
  ["VIBE_ENABLE_UPDATE_CHECKS", "false"],
];

/**
 * The environment a session launch gets: LAUNCH_ENV, plus Vibe's own commit signature turned off when the user has
 * "Credit agents" off — the same setting that empties Claude Code's attribution and strips credits from the messages
 * m4code writes. Only a session can commit, so the probe and the account read keep LAUNCH_ENV alone.
 */
export const sessionEnv = (disableAgentAttribution: boolean): Environment =>
  disableAgentAttribution ? [...LAUNCH_ENV, ["VIBE_INCLUDE_COMMIT_SIGNATURE", "false"]] : LAUNCH_ENV;

/**
 * A text-generation run, in which no tool works whatever the user's config allows. Vibe still lists its core tools to
 * the model, but `disabled_tools` makes it refuse every call to them, `run_typescript`'s included, even under
 * auto-approve (verified against 3.2.9). Background processes and subagents are switched off by settings of their own,
 * and MCP servers and connectors would otherwise start for nothing.
 */
export const TEXT_ENV: Environment = [
  ...LAUNCH_ENV,
  ["VIBE_DISABLED_TOOLS", '["*"]'],
  ["VIBE_ENABLE_BACKGROUND_PROCESSES", "false"],
  ["VIBE_ENABLE_SUBAGENTS", "false"],
  ["VIBE_ENABLE_MCP", "false"],
  ["VIBE_ENABLE_CONNECTORS", "false"],
];
