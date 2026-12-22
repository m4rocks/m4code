import type { SkillCatalogEntry } from "@/protocol/SkillCatalogEntry";
import type { SkillInfo } from "@/protocol/SkillInfo";

/**
 * Pure rules for Settings → Skills: grouping installed packages by source repo, filtering, install-count formatting,
 * and catalog conflict detection (matching `src-tauri/src/skills/mod.rs`).
 */

export type CatalogEntryStatus =
  | { kind: "available" }
  | { kind: "installed" }
  | { kind: "nameInUse"; source: string };

/** Safe skill folder name matching `valid_skill_name` on the host. */
function validSkillName(name: string): boolean {
  return name.length <= 128 && !name.includes("..") && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name);
}

/** `owner/repo` on GitHub, matching `valid_source` on the host. */
function validSource(source: string): boolean {
  const parts = source.trim().split("/");
  return parts.length === 2 && parts.every((part) => /^[A-Za-z0-9._-]+$/.test(part) && part !== "." && part !== "..");
}

function folderName(entry: Pick<SkillCatalogEntry, "name" | "skillId">): string | null {
  if (validSkillName(entry.name)) return entry.name;
  if (validSkillName(entry.skillId)) return entry.skillId;
  return null;
}

export function catalogStatus(
  installed: readonly Pick<SkillInfo, "name" | "source" | "skillId">[],
  entry: Pick<SkillCatalogEntry, "name" | "source" | "skillId">,
): CatalogEntryStatus {
  const sourceLower = entry.source.toLowerCase();
  if (
    installed.some(
      (skill) => skill.source.toLowerCase() === sourceLower && skill.skillId === entry.skillId,
    )
  ) {
    return { kind: "installed" };
  }
  const folder = folderName(entry);
  if (folder !== null) {
    const folderLower = folder.toLowerCase();
    const conflict = installed.find((skill) => skill.name.toLowerCase() === folderLower);
    if (conflict !== undefined) return { kind: "nameInUse", source: conflict.source };
  }
  return { kind: "available" };
}

export function formatInstalls(count: number): string {
  const scaled = (unit: number) => (count / unit).toFixed(1).replace(/\.0$/, "");
  if (count >= 1_000_000) return `${scaled(1_000_000)}M`;
  if (count >= 1_000) return `${scaled(1_000)}k`;
  return String(count);
}

/** Groups installed skills by their `owner/repo` source, sorted alphabetically by source and skill name. */
export function groupBySource(skills: readonly SkillInfo[]): { source: string; skills: SkillInfo[] }[] {
  const map = new Map<string, SkillInfo[]>();
  for (const skill of skills) {
    const key = skill.source || "Local";
    map.set(key, [...(map.get(key) ?? []), skill]);
  }
  return [...map.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([source, list]) => ({
      source,
      skills: [...list].sort((a, b) => a.name.localeCompare(b.name)),
    }));
}

export function filterInstalled(skills: readonly SkillInfo[], query: string): SkillInfo[] {
  const needle = query.trim().toLowerCase();
  return skills.filter((skill) => [skill.name, skill.source, skill.description].some((text) => text.toLowerCase().includes(needle)));
}

/**
 * The repository to offer an "Install repository" button for: the search query itself when it is an `owner/repo`,
 * otherwise the single repository shared by every search result.
 */
export function repoToInstall(
  searchQuery: string | null,
  entries: readonly Pick<SkillCatalogEntry, "source">[],
): string | null {
  if (searchQuery === null) return null;
  const trimmed = searchQuery.trim();
  if (trimmed === "") return null;
  if (validSource(trimmed)) return trimmed;
  const first = entries[0];
  return first !== undefined && entries.every((entry) => entry.source === first.source) ? first.source : null;
}

export function catalogEntryKey(entry: Pick<SkillCatalogEntry, "source" | "skillId">): string {
  return `${entry.source}/${entry.skillId}`;
}
