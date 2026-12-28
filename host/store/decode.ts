/**
 * Reading stored JSON the way serde read it: unknown fields are dropped, absent ones get their default, and anything
 * else is refused in serde's words, which reach the user when a setting is not valid.
 */import { firstBytes } from "../base/text.ts";

export class Invalid extends Error {}

export type Decoder<T> = (value: unknown) => T;

export type Fields = Readonly<Record<string, unknown>>;

function unexpected(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "sequence";
  switch (typeof value) {
    case "boolean":
      return `boolean \`${value}\``;
    case "number":
      return Number.isInteger(value) ? `integer \`${value}\`` : `floating point \`${value}\``;
    case "string":
      return `string ${JSON.stringify(value)}`;
    default:
      return "map";
  }
}

export const wrongType = (value: unknown, expected: string): Invalid =>
  new Invalid(`invalid type: ${unexpected(value)}, expected ${expected}`);

export const isObject = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const string: Decoder<string> = (value) => {
  if (typeof value !== "string") throw wrongType(value, "a string");
  return value;
};

/**
 * What another computer or device calls itself, cut to what a list shows. Names are kept and passed on with every sync,
 * so one without a limit would make each sync too large to be taken, and a removal could no longer get through.
 */
export const label: Decoder<string> = (value) => firstBytes(string(value), 200);

/** An id another computer gave, which is kept and passed on as a name is. */
export const id: Decoder<string> = (value) => {
  const read = string(value);
  if (Buffer.byteLength(read) > 128) throw new Invalid("an id is too long");
  return read;
};

export const boolean: Decoder<boolean> = (value) => {
  if (typeof value !== "boolean") throw wrongType(value, "a boolean");
  return value;
};

const integer =
  (name: string, min: number, max: number): Decoder<number> =>
  (value) => {
    if (typeof value !== "number" || !Number.isInteger(value)) throw wrongType(value, name);
    if (value < min || value > max) throw new Invalid(`invalid value: integer \`${value}\`, expected ${name}`);
    return value;
  };

export const u16 = integer("u16", 0, 0xffff);
export const u32 = integer("u32", 0, 0xffff_ffff);
export const u64 = integer("u64", 0, Number.MAX_SAFE_INTEGER);
export const i64 = integer("i64", Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);

export const nullable =
  <T>(read: Decoder<T>): Decoder<T | null> =>
  (value) =>
    value === null || value === undefined ? null : read(value);

export const array =
  <T>(read: Decoder<T>): Decoder<T[]> =>
  (value) => {
    if (!Array.isArray(value)) throw wrongType(value, "a sequence");
    return value.map((item: unknown) => read(item));
  };

export const pair =
  <A, B>(first: Decoder<A>, second: Decoder<B>): Decoder<[A, B]> =>
  (value) => {
    if (!Array.isArray(value)) throw wrongType(value, "a tuple of size 2");
    if (value.length !== 2) throw new Invalid(`invalid length ${value.length}, expected a tuple of size 2`);
    return [first(value[0]), second(value[1])];
  };

export const object = (value: unknown, expected = "a map"): Fields => {
  if (!isObject(value)) throw wrongType(value, expected);
  return value;
};

/** A string-keyed map, written back with its keys in order, as a Rust `BTreeMap` is. */
export const sortedMap =
  <T>(read: Decoder<T>): Decoder<Record<string, T>> =>
  (value) =>
    Object.fromEntries(
      Object.entries(object(value))
        .sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
        .map(([key, item]) => [key, read(item)]),
    );

/** A field that has to be there. */
export function required<T>(fields: Fields, name: string, read: Decoder<T>): T {
  if (!Object.hasOwn(fields, name)) throw new Invalid(`missing field \`${name}\``);
  return read(fields[name]);
}

/** A field that takes `fallback` when absent; a present `null` is read like any other value. */
export function optional<T>(fields: Fields, name: string, read: Decoder<T>, fallback: T): T {
  return Object.hasOwn(fields, name) ? read(fields[name]) : fallback;
}

/** An `Option` field: absent and `null` are both nothing. */
export function maybe<T>(fields: Fields, name: string, read: Decoder<T>): T | null {
  return Object.hasOwn(fields, name) ? nullable(read)(fields[name]) : null;
}

const quoted = (names: readonly string[]): string => {
  const all = names.map((name) => `\`${name}\``);
  if (all.length === 1) return all[0]!;
  return all.length === 2 ? all.join(" or ") : `one of ${all.join(", ")}`;
};

export const unknownVariant = (value: string, names: readonly string[]): Invalid =>
  new Invalid(`unknown variant \`${value}\`, expected ${quoted(names)}`);

/** A unit enum written as its name. `aliases` are older names that still load. */
export const variant =
  <T extends string>(names: readonly T[], aliases: Readonly<Record<string, T>> = {}): Decoder<T> =>
  (value) => {
    if (typeof value !== "string") throw wrongType(value, "string or map");
    const known = names.find((name) => name === value);
    if (known !== undefined) return known;
    if (Object.hasOwn(aliases, value)) return aliases[value]!;
    // serde lists each variant's older names with it, sorted.
    const accepted = names.flatMap((name) => [...Object.keys(aliases).filter((alias) => aliases[alias] === name), name].sort());
    throw unknownVariant(value, accepted);
  };

/** What `read` makes of `value`, or `null` when it does not read. */
export function attempt<T>(read: Decoder<T>, value: unknown): T | null {
  try {
    return read(value);
  } catch (error) {
    if (error instanceof Invalid) return null;
    throw error;
  }
}

/** The JSON in a column, or `undefined` when it is not JSON. */
export function parseJson(text: unknown): unknown {
  if (typeof text !== "string") return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}
