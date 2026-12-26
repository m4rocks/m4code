import { readFileSync } from "node:fs";
import { expect, it } from "vite-plus/test";

import { SETTINGS_INDEX, searchSettings } from "./settingsIndex";

it("lists the settings of both pages by the labels they show", () => {
  for (const [page, file] of [["general", "GeneralSection"], ["sessions", "SessionsSection"]] as const) {
    const source = readFileSync(`src/settings/${file}.tsx`, "utf8");
    // Rows drawn only once another setting is on ("Auto-compact at", "Hand off to") are found through that one.
    const labels = [...source.matchAll(/^ {8}<\w+Row\b[^>]*?\slabel="([^"]+)"/gm)].map((match) => match[1]);
    expect(labels.length).toBeGreaterThan(5);
    expect(SETTINGS_INDEX.filter((entry) => entry.page === page).map((entry) => entry.label).sort()).toEqual(labels.sort());
  }
});

it("finds a setting by its label before one by another word", () => {
  expect(searchSettings("dark").map((match) => match.label)).toEqual(["Theme"]);
  expect(searchSettings("model")[0]!.label).toBe("Model");
  expect(searchSettings("github close").map((match) => match.label)).toEqual(["Close the session when all GitHub items close"]);
  expect(searchSettings("notifications").map((match) => match.page)).toContain("notifications");
  expect(searchSettings("skills").map((match) => match.page)).toContain("skills");
  expect(searchSettings("updates")[0]).toMatchObject({ page: "updates", label: "Updates" });
  for (const word of ["resume", "startup", "restart", "auto-resume"]) {
    expect(searchSettings(word).map((match) => match.label)).toContain("Auto-resume on startup");
  }
  expect(searchSettings("  ")).toEqual([]);
  expect(searchSettings("zzz")).toEqual([]);
});
