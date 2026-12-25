/** The Effect functions the entry uses. Loading them alone lets the bundle drop every other Effect module. */
import { match, provide, runPromise } from "effect/Effect";

export const Effect = { match, provide, runPromise };
