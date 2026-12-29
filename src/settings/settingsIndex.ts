import type { PageId } from "./SettingsDialog";

/** Every setting the search can reach: its page, its label there, and other words someone may look for it by. */
export const SETTINGS_INDEX: readonly { page: PageId; label: string; words?: string }[] = [
  { page: "general", label: "Theme", words: "dark light appearance colour color" },
  { page: "general", label: "Usage meters", words: "limits quota used left" },
  { page: "general", label: "Credit agents", words: "commit co-author attribution trailer git" },
  { page: "general", label: "Prevent sleep", words: "awake" },
  { page: "general", label: "Keep running in tray", words: "background close window" },
  { page: "general", label: "Start at sign-in", words: "login autostart launch" },
  { page: "general", label: "Auto-resume on startup", words: "resume startup restart auto-resume continue" },
  { page: "devices", label: "Remote access", words: "tailscale https network phone" },
  { page: "general", label: "Shell executable", words: "terminal zsh bash powershell" },
  { page: "sessions", label: "Model", words: "default agent" },
  { page: "sessions", label: "Thinking level", words: "effort reasoning" },
  { page: "sessions", label: "Permission mode", words: "approve approval ask" },
  { page: "sessions", label: "Messages sent while the agent works", words: "steer queue" },
  { page: "sessions", label: "Auto-compact", words: "context tokens" },
  { page: "sessions", label: "Compact when idle", words: "context cache" },
  { page: "sessions", label: "Close nudging", words: "nudge small model loop verify" },
  { page: "sessions", label: "Close the session when all GitHub items close", words: "issue pull request" },
  { page: "sessions", label: "Remove its worktree once merged", words: "cleanup branch" },
  { page: "sessions", label: "Agent suggestions", words: "switch nudge" },
  { page: "sessions", label: "When a usage limit runs out", words: "resume hand off pause quota" },
  { page: "sessions", label: "Notify agents on usage pace and limits", words: "quota" },
  { page: "sessions", label: "Storage on this device", words: "offline conversations" },
  { page: "sessions", label: "Titles and commit messages", words: "text model" },
  { page: "sessions", label: "Architecture", words: "map model" },
  { page: "skills", label: "Skills", words: "installed catalog repo prompt" },
  { page: "notifications", label: "Notifications", words: "alerts push sound desktop finished approval" },
  { page: "updates", label: "Updates", words: "upgrade version release check agents cli" },
  { page: "updates", label: "Automatic checks", words: "schedule six hours background updates" },
  { page: "about", label: "About", words: "version protocol host client" },
];

export interface SettingMatch {
  page: PageId;
  label: string;
}

/** The settings whose label or words hold every word typed, those whose label does first. */
export function searchSettings(query: string): SettingMatch[] {
  const typed = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (typed.length === 0) return [];
  const holds = (text: string) => typed.every((word) => text.toLowerCase().includes(word));
  const named = SETTINGS_INDEX.filter((entry) => holds(entry.label));
  return [...named, ...SETTINGS_INDEX.filter((entry) => !named.includes(entry) && holds(`${entry.label} ${entry.words ?? ""}`))];
}
