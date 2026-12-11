import { describe, expect, it } from "vite-plus/test";

import type { SkillInfo } from "@/protocol/SkillInfo";

import {
  catalogStatus,
  filterInstalled,
  formatInstalls,
  groupBySource,
  repoToInstall,
  validSource,
} from "./skills.logic";

function skill(overrides: Partial<SkillInfo> = {}): SkillInfo {
  return {
    name: "work",
    source: "m4rocks/m4skills",
    skillId: "work",
    description: "Work end to end",
    path: "/data/skills/work",
    enabled: true,
    globalEnabled: true,
    ...overrides,
  };
}

describe("skills.logic", () => {
  it("detects installed skills and case-insensitive name collisions", () => {
    const installed = [skill({ name: "work", source: "m4rocks/m4skills", skillId: "work" })];
    expect(catalogStatus(installed, { name: "work", source: "M4Rocks/m4skills", skillId: "work" })).toEqual({
      kind: "installed",
    });
    expect(catalogStatus(installed, { name: "Work", source: "other/repo", skillId: "work-2" })).toEqual({
      kind: "nameInUse",
      source: "m4rocks/m4skills",
    });
    expect(catalogStatus(installed, { name: "review", source: "other/repo", skillId: "review" })).toEqual({
      kind: "available",
    });
  });

  it("formats install counts compactly", () => {
    expect(formatInstalls(42)).toBe("42");
    expect(formatInstalls(1_000)).toBe("1k");
    expect(formatInstalls(2_450)).toBe("2.5k");
    expect(formatInstalls(1_200_000)).toBe("1.2M");
  });

  it("validates owner/repo strings and derives the installable repository", () => {
    expect(validSource("m4rocks/m4skills")).toBe(true);
    expect(validSource("just-a-keyword")).toBe(false);
    expect(validSource("../escape")).toBe(false);

    expect(repoToInstall("m4rocks/m4skills", [])).toBe("m4rocks/m4skills");
    expect(repoToInstall("m4", [{ source: "m4rocks/m4skills" }, { source: "m4rocks/m4skills" }])).toBe(
      "m4rocks/m4skills",
    );
    expect(repoToInstall("m4", [{ source: "a/b" }, { source: "c/d" }])).toBeNull();
    expect(repoToInstall(null, [{ source: "a/b" }])).toBeNull();
  });

  it("groups installed skills by source and filters across name, source and description", () => {
    const list = [
      skill({ name: "zebra", source: "b/repo", description: "striped" }),
      skill({ name: "alpha", source: "a/repo", description: "first" }),
      skill({ name: "beta", source: "a/repo", description: "second" }),
    ];
    expect(groupBySource(list).map((g) => [g.source, g.skills.map((s) => s.name)])).toEqual([
      ["a/repo", ["alpha", "beta"]],
      ["b/repo", ["zebra"]],
    ]);
    expect(filterInstalled(list, "striped").map((s) => s.name)).toEqual(["zebra"]);
    expect(filterInstalled(list, "a/repo").map((s) => s.name)).toEqual(["alpha", "beta"]);
  });
});
