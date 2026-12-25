import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expect, test } from "vite-plus/test";

import { tempDir } from "../git/test-repo.ts";
import { configPath, readConfig, removeConfig, writeConfig } from "./config.ts";

test("a written config reads back, and a missing or bad file reads as null", async () => {
  const data = tempDir();
  const file = configPath(data, "s1");
  expect(file).toBe(join(data, "bridge", "config", "s1.json"));

  // Nothing written yet.
  expect(await readConfig(file)).toBe(null);

  // A round trip.
  writeConfig(data, "s1", { targets: ["claude", "vibe"], off: ["sessions"] });
  expect(await readConfig(file)).toEqual({ targets: ["claude", "vibe"], off: ["sessions"] });

  // A file that is not JSON at all.
  writeFileSync(file, "not json");
  expect(await readConfig(file)).toBe(null);

  // A file with non-string entries.
  writeFileSync(file, JSON.stringify({ targets: [42], off: [] }));
  expect(await readConfig(file)).toBe(null);

  // A file missing a required field.
  writeFileSync(file, JSON.stringify({ targets: ["claude"] }));
  expect(await readConfig(file)).toBe(null);
});

test("a removed config is gone, and removing one that is not there is harmless", async () => {
  const data = tempDir();
  const file = configPath(data, "s1");
  writeConfig(data, "s1", { targets: ["claude"], off: [] });
  expect(existsSync(file)).toBe(true);

  removeConfig(data, "s1");
  expect(existsSync(file)).toBe(false);
  expect(await readConfig(file)).toBe(null);

  expect(() => removeConfig(data, "s1")).not.toThrow();
});
