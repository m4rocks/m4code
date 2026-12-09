import { useEffect, useState } from "react";

import { Composer } from "@/composer/Composer";
import { useSelection } from "@/runtime/selection";
import { useAppStore } from "@/runtime/store";

import { recentThreads, relativeTime } from "./home.logic";

/** The main pane when no session is selected: the question, the box that starts one, and the sessions last worked on. */
export function Home() {
  const threads = useAppStore((store) => store.threads);
  const projects = useAppStore((store) => store.projects);
  const [now, setNow] = useState(() => Date.now());

  // The ages in the list are relative, so they are re-read once a minute while home is open.
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);

  const recent = recentThreads(Object.values(threads));
  const projectName = (projectId: string | null) =>
    projects.find((project) => project.id === projectId)?.name ?? null;

  return (
    <div className="flex h-full min-h-0 flex-col overflow-y-auto">
      <div className="mx-auto flex w-full max-w-3xl flex-1 flex-col justify-center gap-8 px-6 py-10">
        <div className="text-center">
          <h1 className="text-2xl font-medium tracking-tight text-foreground">What should we build?</h1>
        </div>

        <div className="-mx-3">
          <Composer threadId={null} />
        </div>

        {recent.length > 0 ? (
          <section aria-label="Recent sessions" className="space-y-1 px-0">
            <h2 className="px-3 text-xs font-medium text-subtle-foreground">Recent</h2>
            <ul>
              {recent.map((thread) => (
                <li key={thread.id}>
                  <button
                    type="button"
                    onClick={() => useSelection.getState().select(thread.id)}
                    className="flex w-full items-center gap-3 rounded-md px-3 py-2 text-left outline-none hover:bg-row-hover focus-visible:bg-row-hover"
                  >
                    <span className="min-w-0 flex-1 truncate text-sm text-muted-foreground">{thread.title}</span>
                    {projectName(thread.projectId) ? (
                      <span className="hidden max-w-32 shrink-0 truncate text-xs text-subtle-foreground sm:block">
                        {projectName(thread.projectId)}
                      </span>
                    ) : null}
                    <span className="shrink-0 text-xs tabular-nums text-subtle-foreground">
                      {relativeTime(thread.lastActivity, now)}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        ) : null}

      </div>
    </div>
  );
}
