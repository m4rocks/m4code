import { isDeepStrictEqual } from "node:util";

import type { Event } from "@/protocol/Event";
import type { JsonValue } from "@/protocol/serde_json/JsonValue";

import { type Failure, failure } from "../base/errors.ts";
import { isObject } from "../base/json.ts";
import type { Db } from "../store/db.ts";
import { parseJson } from "../store/decode.ts";
import { readStoredSettings, settingError, type Settings, type StoredSettings, storedSettingsValue } from "../store/settings.ts";

export type SettingUpdate = readonly [path: string, value: unknown];

/** What follows from a changed setting, outside the settings themselves. */
export interface SettingEffects {
  readonly publish: (event: Event) => void;
  /** Hold the wake lock, or let it go. */
  readonly wakeLock: () => void;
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
  /** The decoded settings as last read or written here; `set` replaces it, so reads cost no decode. */
  #cached: StoredSettings | null = null;

  constructor(db: Db, effects: SettingEffects) {
    this.#db = db;
    this.#effects = effects;
  }

  get current(): Settings {
    return this.#stored().settings;
  }

  #stored(): StoredSettings {
    if (this.#cached !== null) return this.#cached;
    let stored: unknown;
    try {
      stored = parseJson(this.#db.prepare("SELECT value FROM settings_kv WHERE scope = ?1 AND path = ?2").get("environment", "settings")?.["value"]) ?? null;
    } catch {
      // A read the database refused is not an empty store; read again next time instead of caching defaults.
      return readStoredSettings(null);
    }
    return (this.#cached = readStoredSettings(stored));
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
    let stored: StoredSettings | null = null;
    if (current !== null) {
      const next = readStoredSettings(current);
      stored = next;
      const refused = changed.find((key) => Object.hasOwn(next.unreadable, key));
      if (refused !== undefined) {
        const why = settingError(refused, next.unreadable[refused]) ?? "it is an older name of a setting that has a value.";
        return failure(`That setting is not valid: ${why}`);
      }
    }
    try {
      this.#db.transaction(() => {
        if (stored !== null && !this.#db.setSetting("environment", "settings", storedSettingsValue(stored))) {
          throw new Error("settings");
        }
        if (client !== null && !this.#db.setSetting("environment", "client", client)) {
          throw new Error("client");
        }
      });
    } catch {
      return failure("The settings could not be saved.");
    }
    if (stored !== null) {
      this.#cached = stored;
      this.#effects.wakeLock();
    }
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
