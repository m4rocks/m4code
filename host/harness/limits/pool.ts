import type { UsageLimits } from "../../store/limits.ts";

/** One group of models that share limits, by the name the provider gives it. */
export interface Pool {
  readonly name: string;
  readonly usage: UsageLimits;
}
