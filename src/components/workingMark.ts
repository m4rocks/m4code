import { CircleDotDashed } from "lucide-react";

/** The turning circle of something at work: the open session in the list, and the checklist's current step. */
export const WORKING_MARK = {
  icon: CircleDotDashed,
  // A full turn in three seconds: the default second-long spin reads as busy rather than at work.
  motion: "animate-[spin_3s_linear_infinite]",
};
