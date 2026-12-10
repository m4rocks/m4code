import { ArrowUp, Folder } from "lucide-react";
import { useEffect, useState } from "react";

import type { Project } from "@/protocol/Project";
import { api, type BrowseResult } from "@/runtime/api";
import { useAppStore } from "@/runtime/store";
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
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/ui/select";

/**
 * Adding a project on a remote host (or from the browser): browses that host's folders over `fs.browse` and calls
 * `projects.add` on the chosen device.
 */
export function AddProjectDialog({
  open,
  onOpenChange,
  defaultHostId,
  onAdded,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  defaultHostId?: string | null;
  onAdded?: (project: Project) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <ProjectBrowser
          defaultHostId={defaultHostId ?? null}
          onAdded={onAdded}
          onClose={() => onOpenChange(false)}
        />
      </DialogContent>
    </Dialog>
  );
}

function ProjectBrowser({
  defaultHostId,
  onAdded,
  onClose,
}: {
  defaultHostId: string | null;
  onAdded?: (project: Project) => void;
  onClose: () => void;
}) {
  const environments = useAppStore((state) => state.environments);
  const primaryHostId = useAppStore((state) => state.primaryHostId);
  const orderedEnvs = Object.values(environments).sort(
    (a, b) => Number(b.isLocal) - Number(a.isLocal) || a.name.localeCompare(b.name),
  );
  const [hostId, setHostId] = useState<string | null>(
    () => defaultHostId ?? primaryHostId ?? orderedEnvs[0]?.id ?? null,
  );
  const [listing, setListing] = useState<BrowseResult | null>(null);
  const [path, setPath] = useState("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api.browse(undefined, hostId).then(
      (home) => {
        if (cancelled) return;
        setListing(home);
        setPath(home.path);
        setError(null);
      },
      (cause: unknown) => {
        if (!cancelled) setError(String(cause));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [hostId]);

  const browse = (to?: string) => {
    void api
      .browse(to, hostId)
      .then((next) => {
        setListing(next);
        setPath(next.path);
        setError(null);
      })
      .catch((cause: unknown) => setError(String(cause)));
  };

  const submit = (target: string) => {
    void api
      .addProject(target, hostId)
      .then((project) => {
        onAdded?.(project);
        onClose();
      })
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
        {orderedEnvs.length > 1 ? (
          <Select value={hostId ?? ""} onValueChange={(next) => setHostId(next)}>
            <SelectTrigger size="sm" aria-label="Target device" className="h-7 text-xs">
              <SelectValue placeholder="Choose device" />
            </SelectTrigger>
            <SelectContent>
              {orderedEnvs.map((env) => (
                <SelectItem key={env.id} value={env.id} className="text-xs">
                  {env.name}
                  {env.isLocal ? " (this computer)" : ""}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : null}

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
                <Folder aria-hidden className="size-[13px] shrink-0 text-subtle-foreground" />
                <span className="min-w-0 truncate">{entry.name}</span>
              </button>
            ))
          )}
        </div>

        {error === null ? null : <p className="text-xs text-destructive">{error}</p>}
      </div>

      <DialogFooter>
        <Button variant="outline" size="sm" onClick={onClose}>
          Cancel
        </Button>
        <Button size="sm" disabled={path.trim().length === 0} onClick={() => submit(path.trim())}>
          Add folder
        </Button>
      </DialogFooter>
    </>
  );
}
