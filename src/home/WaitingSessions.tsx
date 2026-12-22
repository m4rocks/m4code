import { CircleQuestionMark } from "lucide-react";
import { useMemo } from "react";

import { HarnessLogo } from "@/components/HarnessLogo";
import { useSelection } from "@/runtime/selection";
import { useAppStore } from "@/runtime/store";
import { paletteSessions } from "@/shell/commands/palette.logic";

/** Under the box on the start screen: the sessions stopped until the user answers, which come before new work. */
export function WaitingSessions() {
  const threads = useAppStore((state) => state.threads);
  const projects = useAppStore((state) => state.projects);
  const waiting = useMemo(
    () => paletteSessions(Object.values(threads), null, null).filter((thread) => thread.status === "needsYou"),
    [threads],
  );
  if (waiting.length === 0) return null;
  return (
    <section aria-label="Waiting for you" className="mt-6 hidden px-1 md:block">
      <h2 className="px-2.5 pb-1.5 text-[13px] font-medium text-muted-foreground">Waiting for you</h2>
      {waiting.slice(0, 3).map((thread) => (
        <button
          key={thread.id}
          type="button"
          onClick={() => useSelection.getState().select(thread.id)}
          className="flex min-h-11 w-full py-1.5 min-w-0 items-center gap-2.5 rounded-md px-2.5 text-left text-[14px] outline-none transition-colors hover:bg-row-hover focus-visible:ring-1 focus-visible:ring-ring"
        >
          <CircleQuestionMark aria-hidden className="size-[15px] shrink-0 text-info" />
          <span className="flex min-w-0 flex-col">
            <span className="truncate text-foreground">{thread.title}</span>
            {thread.currentStep && <span className="truncate text-[12.5px] text-muted-foreground">{thread.currentStep}</span>}
          </span>
          <span className="ml-auto flex shrink-0 items-center gap-1.5 text-[12.5px] text-subtle-foreground">
            <HarnessLogo harness={thread.harness} className="size-3" />
            {projects.find((project) => project.id === thread.projectId)?.name}
          </span>
        </button>
      ))}
    </section>
  );
}
