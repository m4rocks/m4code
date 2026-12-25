import { isDeepStrictEqual } from "node:util";

import type { Event } from "@/protocol/Event";
import type { JsonValue } from "@/protocol/serde_json/JsonValue";

import { type Failure, failure } from "../base/errors.ts";
import { isObject } from "../base/json.ts";
import type { Db } from "../store/db.ts";
import { readStoredSettings, settingError, type Settings, type StoredSettings, storedSettingsValue } from "../store/settings.ts";

export type SettingUpdate = readonly [path: string, value: unknown];

/** What follows from a changed setting, outside the settings themselves. */
export interface SettingEffects {
  readonly publish: (event: Event) => void;
  /** Hold the wake lock, or let it go. */
  readonly wakeLock: (on: boolean) => void;
  /** Note when a setting that linked desktops share was changed here. */
  readonly recordChange: (path: string, value: unknown) => void;
  /** Something the list of harnesses is made of has changed. */
  readonly harnessesChanged: () => void;
  /** Something a running session's MCP server lists or allows has changed. */
  readonly mcpConfigChanged: () => void;
}

/** The settings the harness list is made of: a write to one of them changes the list a client sees. */
const HARNESS_KEYS: ReadonlySet<string> = new Set([
  "enabled_harnesses",
  "claude_path",
  "claude_models",
  "claude_picked",
  "harness_modes",
  "harness_commands",
  "custom_subagents",
]);

/** The settings a running session's MCP server reads: a write to one of them changes what it lists or allows. */
const MCP_KEYS: ReadonlySet<string> = new Set([
  "enabled_harnesses",
  "custom_subagents",
  "claude_subagents",
  "m4code_tools_off",
]);

const CLIENT = "client.";

/** Set the value at a dotted path, making the objects on the way. */
export function setPath(target: Record<string, unknown>, path: string, value: unknown): void {
  const parts = path.split(".").filter((part) => part !== "");
  const last = parts.pop();
  if (last === undefined) return;
  let here = target;
  for (const part of parts) {
    const next = Object.hasOwn(here, part) ? here[part] : undefined;
    if (isObject(next)) here = next as Record<string, unknown>;
    else here = define(here, part, {});
  }
  define(here, last, value);
}

/** A path comes from a client, so a name like `__proto__` has to be a key like any other. */
function define<T>(object: Record<string, unknown>, key: string, value: T): T {
  Object.defineProperty(object, key, { value, writable: true, enumerable: true, configurable: true });
  return value;
}

/** The environment's settings: the one place that reads and writes them. */
export class SettingsService {
  readonly #db: Db;
  readonly #effects: SettingEffects;

  constructor(db: Db, effects: SettingEffects) {
    this.#db = db;
    this.#effects = effects;
  }

  get current(): Settings {
    return this.#stored().settings;
  }

  #stored(): StoredSettings {
    return readStoredSettings(this.#db.setting("environment", "settings"));
  }

  /** What clients see: the settings, with the clients' own keys beside them. */
  get value(): JsonValue {
    const client = this.#db.setting("environment", "client");
    return (isObject(client) ? { ...this.current, client } : this.current) as unknown as JsonValue;
  }

  /**
   * Set several dotted paths in one write, and publish the settings once. A path under `client.` is stored as given;
   * anything else must still read as a setting, or nothing is written. `shared` also notes the time of the change for
   * linked desktops, which a value that came from one of them must not.
   */
  set(updates: readonly SettingUpdate[], shared: boolean): Failure | null {
    if (updates.length === 0) return null;
    let client: Record<string, unknown> | null = null;
    let current: Record<string, unknown> | null = null;
    const changed: string[] = [];
    for (const [path, value] of updates) {
      if (path.startsWith(CLIENT)) {
        client ??= this.#clientKeys();
        setPath(client, path.slice(CLIENT.length), value);
      } else {
        // From the saved value, never from defaults: a key this build cannot read is still written back.
        current ??= structuredClone(storedSettingsValue(this.#stored()));
        setPath(current, path, value);
        changed.push(path.split(".")[0] ?? path);
      }
    }
    if (current !== null) {
      const stored = readStoredSettings(current);
      const refused = changed.find((key) => Object.hasOwn(stored.unreadable, key));
      if (refused !== undefined) {
        const why = settingError(refused, stored.unreadable[refused]) ?? "it is an older name of a setting that has a value.";
        return failure(`That setting is not valid: ${why}`);
      }
      this.#db.setSetting("environment", "settings", storedSettingsValue(stored));
      this.#effects.wakeLock(stored.settings.wake_lock);
    }
    if (client !== null) this.#db.setSetting("environment", "client", client);
    if (shared) for (const [path, value] of updates) this.#effects.recordChange(path, value);
    this.#effects.publish({ type: "settings", settings: this.value });
    // After the save and the publish, so a push error cannot prevent the setting from being saved or announced.
    if (current !== null && changed.some((key) => MCP_KEYS.has(key))) this.#effects.mcpConfigChanged();
    return null;
  }

  #clientKeys(): Record<string, unknown> {
    const stored = this.#db.setting("environment", "client");
    return isObject(stored) ? structuredClone(stored) as Record<string, unknown> : {};
  }

  /** Change the settings and save what changed. */
  edit(change: (settings: Settings) => void): Failure | null {
    const before = this.current;
    const after = structuredClone(before);
    change(after);
    return this.save(before, after);
  }

  /** Write what changed between two values, one top-level key at a time. */
  save(before: Settings, after: Settings): Failure | null {
    for (const [key, value] of Object.entries(after)) {
      if (isDeepStrictEqual(before[key as keyof Settings], value)) continue;
      const refused = this.set([[key, value]], true);
      if (refused !== null) return refused;
      if (HARNESS_KEYS.has(key)) this.#effects.harnessesChanged();
    }
    return null;
  }
}

/** One-time move of the old on/off switch at `client.intelligence.scout` into `scout_model`. */
export function migrateScoutSetting(db: Db): void {
  const client = db.setting("environment", "client");
  if (!isObject(client) || !isObject(client["intelligence"]) || !Object.hasOwn(client["intelligence"], "scout")) return;
  const { scout, ...intelligence } = client["intelligence"];
  db.setSetting("environment", "client", { ...client, intelligence });
  if (scout !== false) return;
  const stored = db.setting("environment", "settings");
  const settings = isObject(stored) ? stored : {};
  if (!Object.hasOwn(settings, "scout_model")) db.setSetting("environment", "settings", { ...settings, scout_model: "none" });
}
