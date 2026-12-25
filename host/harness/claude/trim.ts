/**
 * What a m4code session of Claude Code goes without: features and tools for the claude.ai app and for running Claude
 * Code on its own, which m4code's own UI replaces, and the skills the user turned off. It is set for that session
 * only (the Agent SDK's `settings` option), so Claude Code run in a terminal keeps everything.
 *
 * A feature flag such as `disableWorkflows` removes the feature, its tools and Claude Code's instructions about it. A
 * bare tool name in `permissions.deny` removes that tool's definition (a scoped rule like `Bash(rm *)` would only
 * block calls).
 *
 * There are no output caps (`BASH_MAX_OUTPUT_LENGTH`, `CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS`): in measured runs on
 * Claude Code 2.1.319, even a 10,000-character Bash cap cut Claude's normal batched reads, so it re-read them in
 * smaller calls and used twice the tokens.
 */
import { Effect } from "effect";

import { type Failure, failure } from "../../base/errors.ts";
import type { Settings } from "../../store/settings.ts";

export type SkillLimits = Settings["limits"];

/**
 * In the order the settings are written. Plan mode, AskUserQuestion (m4code draws it), notebooks, background tasks,
 * the Explore and Plan agents and the git instructions stay, since the model expects them.
 */
const KEYS = [
  ["enableArtifact", false],
  ["disableArtifact", true],
  ["disableBundledSkills", true],
] as const;
const MORE_KEYS = [
  ["disableWorkflows", true],
  ["disableRemoteControl", true],
  ["disableClaudeAiConnectors", true],
] as const;
const DENIED = ["CronCreate", "CronDelete", "CronList", "ScheduleWakeup", "RemoteTrigger", "SendMessage", "PushNotification", "DesignSync", "ReportFindings"];

/** The settings a session starts with. */
export function sessionSettings(limits: SkillLimits): Record<string, unknown> {
  return {
    ...Object.fromEntries(KEYS),
    env: { CLAUDE_CODE_DISABLE_CLAUDE_API_SKILL: "1", CLAUDE_CODE_DISABLE_ADVISOR_TOOL: "1" },
    ...Object.fromEntries(MORE_KEYS),
    permissions: { deny: [...DENIED] },
    // Skills Claude no longer sees; the user can still type them.
    ...(limits.skills_off.length === 0
      ? {}
      : { skillOverrides: Object.fromEntries(limits.skills_off.map((name) => [name, "off"])) }),
  };
}

/** The page's skills field: names separated by commas or spaces. */
export const parseSkillLimits = (skills: string): Effect.Effect<SkillLimits, Failure> =>
  Effect.suspend(() => {
    const names = new Set<string>();
    for (const part of skills.split(/[, \n]/)) {
      const name = part.trim();
      if (name === "") continue;
      if (!/^[A-Za-z0-9_:.-]+$/.test(name)) {
        return Effect.fail(failure(`Skills: “${name}” is not a skill name (letters, digits, - _ : .).`));
      }
      names.add(name);
    }
    return Effect.succeed({ skills_off: [...names] });
  });

/** The skills field as text, for the page. */
export const skillLimitsText = (limits: SkillLimits): string => limits.skills_off.join(", ");
