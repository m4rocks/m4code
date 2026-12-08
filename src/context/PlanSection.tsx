import { Circle, CircleCheck, CircleDashed, Loader2 } from "lucide-react";

import type { PlanItem } from "@/protocol/PlanItem";
import { cn } from "@/lib/utils";

import { PanelSection } from "./PanelSection";

/** The agent's checklist for the turn: what it plans, what it is on, what it finished. */

function PlanStatusIcon({ status }: { status: string }) {
  switch (status) {
    case "completed":
      return <CircleCheck aria-label="completed" role="img" className="size-3.5 shrink-0 text-success" />;
    case "in_progress":
      return <Loader2 aria-label="in progress" role="img" className="size-3.5 shrink-0 animate-spin text-foreground" />;
    case "pending":
      return <Circle aria-label="pending" role="img" className="size-3.5 shrink-0 text-subtle-foreground" />;
    default:
      return <CircleDashed aria-label={status} role="img" className="size-3.5 shrink-0 text-subtle-foreground" />;
  }
}

export function PlanSection({ plan }: { plan: PlanItem[] }) {
  if (plan.length === 0) return null;
  const done = plan.filter((item) => item.status === "completed").length;
  return (
    <PanelSection title="Plan" badge={`${done}/${plan.length}`}>
      <ul className="flex flex-col gap-0.5">
        {plan.map((item, index) => (
          <li key={`${index}:${item.text}`} className="flex items-start gap-1.5 rounded-md px-1 py-0.5">
            <span className="mt-0.5 flex size-4 items-center justify-center">
              <PlanStatusIcon status={item.status} />
            </span>
            <span
              className={cn(
                "min-w-0 flex-1 text-xs leading-5",
                item.status === "completed" ? "text-subtle-foreground" : "text-foreground",
              )}
            >
              {item.text}
            </span>
          </li>
        ))}
      </ul>
    </PanelSection>
  );
}
