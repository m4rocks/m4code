/** The inline config an agent takes in an environment variable, for an adapter that adds its own settings to it. */
import { Effect } from "effect";

import { type Failure, failure, messageOf } from "../base/errors.ts";
import { isObject, type JsonObject } from "../base/json.ts";

export const parseConfig = (text: string | undefined, label: string): Effect.Effect<JsonObject, Failure> =>
  Effect.suspend(() => {
    let value: unknown;
    try {
      value = JSON.parse(text?.trim() || "{}");
    } catch (error) {
      return Effect.fail(failure(`${label}: ${messageOf(error)}`, error));
    }
    return isObject(value) ? Effect.succeed(value) : Effect.fail(failure(`${label}: it is not a JSON object`));
  });

/** The JSON object in environment variable `variable`; empty when it is not set. */
export const inlineConfig = (variable: string): Effect.Effect<JsonObject, Failure> =>
  parseConfig(process.env[variable], `Invalid ${variable}`);
