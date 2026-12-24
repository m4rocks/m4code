import type { UsageLimits } from "../../store/limits.ts";

/** One group of models that share limits, by the name the provider gives it. */
export interface Pool {
  readonly name: string;
  readonly usage: UsageLimits;
  /** Only the models whose id starts with this, ending in `/`, spend from these limits; the agent's others have none. */
  readonly models?: string;
}
