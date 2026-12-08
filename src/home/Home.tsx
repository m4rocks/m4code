import { useEffect, useState } from "react";
import { toast } from "sonner";

import { Composer } from "@/composer/Composer";
import { harnessAccent } from "@/composer/controls.logic";
import { api, type ImporterPreview } from "@/runtime/api";
import { useSelection } from "@/runtime/selection";
import { useAppStore } from "@/runtime/store";
import { cn } from "@/lib/utils";

import { importOffer, recentThreads, relativeTime } from "./home.logic";

/**
 * The main pane when no session is selected: the serif question, the box that starts one, the sessions last
 * worked on, and, when the host finds an older m4code's data, one line offering to bring it over.
 */
export function Home() {
  const threads = useAppStore((store) => store.threads);
  const projects = useAppStore((store) => store.projects);
  const [preview, setPreview] = useState<ImporterPreview | null>(null);
  const [importing, setImporting] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    let cancelled = false;
    api
      .importerPreview()
      .then((found) => {
        if (!cancelled) setPreview(found);
      })
      .catch(() => {
        // An older host has no importer; home just does not offer the import.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // The ages in the list are relative, so they are re-read once a minute while home is open.
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);

  const recent = recentThreads(Object.values(threads));
  const offer = importOffer(preview);
  const projectName = (projectId: string | null) =>
    projects.find((project) => project.id === projectId)?.name ?? null;

  const runImport = async () => {
    setImporting(true);
    try {
      const result = await api.runImporter();
      setPreview(null);
      toast.success(
        `Imported ${result.threads} ${result.threads === 1 ? "session" : "sessions"}`,
        { description: `In ${result.projects} ${result.projects === 1 ? "project" : "projects"}.` },
      );
    } catch (error) {
      toast.error("Could not import the old sessions", {
        description: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setImporting(false);
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col overflow-y-auto">
      <div className="mx-auto flex w-full max-w-3xl flex-1 flex-col justify-center gap-8 px-6 py-10">
        <div className="space-y-2 text-center">
          <h1 className="font-serif text-2xl text-foreground">What should we build?</h1>
          <p className="mx-auto max-w-md text-sm text-balance text-muted-foreground">
            Pick a project and describe the work. The session runs on the host, in the CLI you already use.
          </p>
        </div>

        <div className="-mx-3">
          <Composer threadId={null} />
        </div>

        {recent.length > 0 ? (
          <section aria-label="Recent sessions" className="space-y-1.5">
            <h2 className="px-1 text-xs font-medium text-subtle-foreground">Recent</h2>
            <ul className="overflow-hidden rounded-lg border bg-card">
              {recent.map((thread) => (
                <li key={thread.id} className="border-b last:border-b-0">
                  <button
                    type="button"
                    onClick={() => useSelection.getState().select(thread.id)}
                    className="flex w-full items-center gap-2.5 px-3 py-2 text-left outline-none hover:bg-row-hover focus-visible:bg-row-hover"
                  >
                    <span
                      className={cn("size-1.5 shrink-0 rounded-full", harnessAccent(thread.harness))}
                      aria-hidden="true"
                    />
                    <span className="min-w-0 flex-1 truncate text-sm text-foreground">{thread.title}</span>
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

        {offer ? (
          <p className="text-center text-xs text-muted-foreground">
            {offer}{" "}
            <button
              type="button"
              disabled={importing}
              onClick={() => void runImport()}
              className="rounded-sm underline underline-offset-4 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60 disabled:pointer-events-none disabled:opacity-50"
            >
              {importing ? "Importing…" : "Import them"}
            </button>
          </p>
        ) : null}
      </div>
    </div>
  );
}
