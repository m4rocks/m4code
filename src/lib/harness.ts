import type { Harness } from "@/protocol/Harness";
import type { HarnessInfo } from "@/protocol/HarnessInfo";

const HARNESS_DETAILS: Record<Harness, { label: string; text?: string; meter?: string }> = {
  claude: { label: "Claude Code", text: "text-harness-claude", meter: "bg-harness-claude" },
  codex: { label: "Codex", text: "text-harness-codex", meter: "bg-harness-codex" },
  opencode: { label: "OpenCode" },
  antigravity: { label: "Antigravity", text: "text-harness-antigravity", meter: "bg-harness-antigravity" },
  vibe: { label: "Mistral Vibe", text: "text-harness-vibe", meter: "bg-harness-vibe" },
};

export const HARNESSES = Object.keys(HARNESS_DETAILS) as readonly Harness[];

export function isHarness(value: string): value is Harness {
  return Object.hasOwn(HARNESS_DETAILS, value);
}

export function harnessLabel(harness: Harness, info?: HarnessInfo): string {
  return info?.name ?? HARNESS_DETAILS[harness].label;
}

export function harnessColorClass(harness: Harness, fallback = "text-muted-foreground"): string {
  return HARNESS_DETAILS[harness].text ?? fallback;
}

export function harnessMeterTone(harness: Harness | null | undefined, fallback = "bg-foreground"): string {
  return (harness ? HARNESS_DETAILS[harness].meter : undefined) ?? fallback;
}
