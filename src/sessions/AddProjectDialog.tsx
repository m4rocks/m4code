import { ArrowUp, Folder } from "lucide-react";
import { useEffect, useState } from "react";

import { api, type BrowseResult } from "@/runtime/api";
import { Button } from "@/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/ui/dialog";
import { Input } from "@/ui/input";

/**
 * Adding a project from a browser tab, which has no folder picker of its own: the host's folders, browsed from home.
 * The desktop app uses its native picker instead (the sidebar's project menu) and never opens this.
 */
export function AddProjectDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        {/* The dialog only mounts its content while open, so each visit starts from the picker again. */}
        <ProjectPicker onClose={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  );
}

function ProjectPicker({ onClose }: { onClose: () => void }) {
  const [listing, setListing] = useState<BrowseResult | null>(null);
  const [path, setPath] = useState("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api.browse().then(
      (home) => {
        if (cancelled) return;
        setListing(home);
        setPath(home.path);
      },
      (cause: unknown) => {
        if (!cancelled) setError(String(cause));
      },
    );
    return () => {
      cancelled = true;
    };
  }, []);

  const browse = (to?: string) => {
    void api
      .browse(to)
      .then((next) => {
        setListing(next);
        setPath(next.path);
        setError(null);
      })
      .catch((cause: unknown) => setError(String(cause)));
  };

  const submit = (target: string) => {
    void api
      .addProject(target)
      .then(onClose)
      .catch((cause: unknown) => setError(String(cause)));
  };

  const directories = listing === null ? [] : listing.entries.filter((entry) => entry.dir);

  return (
    <>
      <DialogHeader>
        <DialogTitle>Add a project</DialogTitle>
        <DialogDescription>Pick the folder a repository lives in.</DialogDescription>
      </DialogHeader>

      <div className="flex flex-col gap-2">
        <div className="flex items-center gap-1.5">
          <Button
            variant="outline"
            size="xs"
            aria-label="Parent folder"
            disabled={listing === null || listing.parent === null}
            onClick={() => browse(listing?.parent ?? undefined)}
          >
            <ArrowUp />
          </Button>
          <Input
            value={path}
            onChange={(event) => setPath(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && path.trim().length > 0) submit(path.trim());
            }}
            aria-label="Folder path"
            className="h-7 font-mono text-xs"
          />
        </div>

        <div className="h-56 overflow-y-auto rounded-md border border-panel-border bg-inset p-1">
          {directories.length === 0 ? (
            <p className="px-2 py-1 text-xs text-subtle-foreground">No folders here.</p>
          ) : (
            directories.map((entry) => (
              <button
                key={entry.path}
                type="button"
                onClick={() => browse(entry.path)}
                className="flex w-full items-center gap-1.5 rounded-sm px-1.5 py-1 text-left text-xs outline-none hover:bg-row-hover focus-visible:ring-1 focus-visible:ring-ring"
              >
                <Folder aria-hidden className="size-3 shrink-0 text-subtle-foreground" />
                <span className="min-w-0 truncate">{entry.name}</span>
              </button>
            ))
          )}
        </div>

        {error !== null && <p className="text-xs text-destructive">{error}</p>}
      </div>

      <DialogFooter>
        <Button variant="ghost" size="sm" onClick={onClose}>
          Cancel
        </Button>
        <Button size="sm" disabled={path.trim().length === 0} onClick={() => submit(path.trim())}>
          Add this folder
        </Button>
      </DialogFooter>
    </>
  );
}
