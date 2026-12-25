import { Effect } from "effect";

import { refuse, type RpcError } from "../base/errors.ts";
import * as d from "../store/decode.ts";

/** A call's parameters, read once at the edge. What does not read is refused in words that name the field. */
export const read = <T>(params: unknown, from: (fields: d.Fields) => T): Effect.Effect<T, RpcError> =>
  Effect.suspend(() => {
    try {
      return Effect.succeed(from(d.object(params, "an object")));
    } catch (error) {
      if (error instanceof d.Invalid) return refuse("bad_request", `Bad parameters: ${error.message}`);
      throw error;
    }
  });

export const readId = (params: unknown): Effect.Effect<string, RpcError> => read(params, (fields) => d.required(fields, "id", d.string));

export const notFound = (what: string): RpcError => refuse("not_found", `No such ${what}.`);
