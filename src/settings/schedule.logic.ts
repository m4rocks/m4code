import type { Scheduled } from "@/protocol/Scheduled";

/** How often a scheduled prompt repeats; the host stores minutes, or none for a one-off. */
export type Repeat = "once" | "hourly" | "daily" | "weekly";

const MINUTES: Record<Exclude<Repeat, "once">, number> = {
  hourly: 60,
  daily: 24 * 60,
  weekly: 7 * 24 * 60,
};

export const REPEATS: { value: Repeat; label: string }[] = [
  { value: "once", label: "Once" },
  { value: "hourly", label: "Every hour" },
  { value: "daily", label: "Every day" },
  { value: "weekly", label: "Every week" },
];

export function everyMins(repeat: Repeat): number | null {
  if (repeat === "once") return null;
  return MINUTES[repeat];
}

/** The repeat a stored schedule reads as; an interval this page cannot set shows in minutes. */
export function repeatLabel(entry: Pick<Scheduled, "everyMins">): string {
  const minutes = entry.everyMins;
  if (minutes === null) return "Once";
  const named = REPEATS.find((repeat) => everyMins(repeat.value) === minutes);
  return named?.label ?? `Every ${minutes} minutes`;
}

/** `datetime-local` speaks local wall time without a zone; the host stores epoch milliseconds. */
export function fromLocalInput(value: string): number | null {
  if (value === "") return null;
  const at = new Date(value).getTime();
  return Number.isNaN(at) ? null : at;
}

export function toLocalInput(at: number): string {
  const date = new Date(at);
  const pad = (n: number) => n.toString().padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Why a new schedule cannot be saved yet, or null when it can. The host checks again; this keeps Save honest. */
export function draftProblem(draft: { cwd: string; prompt: string; nextAt: number | null }, now: number): string | null {
  if (draft.cwd === "") return "Pick a project.";
  if (draft.prompt.trim() === "") return "Write the prompt to send.";
  if (draft.nextAt === null) return "Pick when it first runs.";
  if (draft.nextAt <= now) return "Pick a time in the future.";
  return null;
}
