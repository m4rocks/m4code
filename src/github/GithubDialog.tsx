import { useQuery } from "@tanstack/react-query";
import { CircleDot, ExternalLink, GitPullRequest, RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";

import { usePlatform } from "@/platform/usePlatform";
import { api, type GithubItem } from "@/runtime/api";
import { useSelection } from "@/runtime/selection";
import { useAppStore } from "@/runtime/store";
import { registerCommands } from "@/shell/commands";
import { preferredCwd } from "@/terminal/tabs.logic";
import { Button } from "@/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/ui/select";
import { cn } from "@/lib/utils";

import {
  KINDS,
  STATES,
  kindLabel,
  stateLabel,
  updatedLabel,
  type GithubKind,
  type GithubState,
} from "./github.logic";

/**
 * The GitHub dialog: issues and pull requests for the selected session's repository, opened by `github.open`
 * (mod+shift+g). The host runs `gh` (`github.list`), so a folder that is not a repository, or a machine without
 * `gh` signed in, shows the host's sentence rather than an empty list.
 */

function ItemRow({
  item,
  kind,
  fetchedAt,
  onOpen,
}: {
  item: GithubItem;
  kind: GithubKind;
  /** When the list arrived; the row's "updated" is measured against the fetch, not the render. */
  fetchedAt: number;
  onOpen: () => void;
}) {
  const Icon = kind === "issues" ? CircleDot : GitPullRequest;
  const closed = item.state.toLowerCase() !== "open";
  const merged = item.state.toLowerCase() === "merged";
  return (
    <button
      type="button"
      onClick={onOpen}
      className="group flex w-full cursor-pointer items-start gap-2.5 px-4 py-2 text-left outline-none transition-colors hover:bg-row-hover"
    >
      <Icon
        aria-hidden
        className={cn(
          "mt-0.5 size-3.5 shrink-0",
          merged ? "text-state-merged" : closed ? "text-state-closed" : "text-state-open",
        )}
      />
      <span className="min-w-0 flex-1">
        <span className="flex items-baseline gap-1.5">
          <span className="truncate text-sm text-foreground">{item.title}</span>
          <span className="shrink-0 font-mono text-xs text-subtle-foreground">#{item.number}</span>
        </span>
        <span className="mt-0.5 block truncate text-xs text-muted-foreground">
          {item.author} · updated {updatedLabel(item.updatedAt, fetchedAt)}
        </span>
      </span>
      <ExternalLink
        aria-hidden
        className="mt-0.5 size-3.5 shrink-0 text-subtle-foreground opacity-0 group-hover:opacity-100"
      />
    </button>
  );
}

export function GithubDialog() {
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<GithubKind>("issues");
  const [state, setState] = useState<GithubState>("open");
  const platform = usePlatform();
  const threadId = useSelection((store) => store.threadId);
  const threads = useAppStore((store) => store.threads);
  const projects = useAppStore((store) => store.projects);
  const home = useAppStore((store) => store.welcome?.home ?? null);

  useEffect(
    () =>
      registerCommands([
        {
          id: "github.open",
          title: "GitHub issues and pull requests",
          group: "General",
          shortcut: "mod+shift+g",
          run: () => setOpen(true),
        },
      ]),
    [],
  );

  const cwd = preferredCwd({
    threadCwd: threadId === null ? null : (threads[threadId]?.cwd ?? null),
    projects,
    home,
  });

  const items = useQuery({
    queryKey: ["github", cwd, kind, state],
    queryFn: () => api.github(cwd ?? "", kind, state),
    enabled: open && cwd !== null,
  });

  const openItem = (item: GithubItem) => {
    if (platform === null) return;
    void platform.openExternal(item.url).catch((error: unknown) => {
      toast.error("Cannot open that link", { description: String(error) });
    });
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="max-w-[min(680px,calc(100vw-2rem))] gap-0 overflow-hidden p-0 sm:max-w-[min(680px,calc(100vw-2rem))]">
        <div className="px-4 pt-3 pb-2">
          <DialogTitle className="text-base font-medium tracking-tight text-foreground">GitHub</DialogTitle>
          <DialogDescription className="text-xs text-muted-foreground">
            {cwd === null ? "No folder is selected yet." : cwd}
          </DialogDescription>
        </div>

        <div className="flex items-center gap-2 border-y border-border px-4 py-2">
          <div role="tablist" aria-label="Issues or pull requests" className="flex items-center rounded-md bg-muted p-[3px]">
            {KINDS.map((candidate) => (
              <button
                key={candidate}
                type="button"
                role="tab"
                aria-selected={candidate === kind}
                onClick={() => setKind(candidate)}
                className={cn(
                  "cursor-pointer rounded-sm px-2.5 py-1 text-xs outline-none transition-colors",
                  candidate === kind
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {kindLabel(candidate)}
              </button>
            ))}
          </div>

          <Select value={state} onValueChange={(next) => setState(next as GithubState)}>
            <SelectTrigger size="sm" aria-label="Open or closed" className="min-w-28">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {STATES.map((candidate) => (
                <SelectItem key={candidate} value={candidate}>
                  {stateLabel(candidate)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          <Button
            size="icon-xs"
            variant="ghost"
            aria-label="Refresh"
            className="ml-auto"
            disabled={items.isFetching}
            onClick={() => void items.refetch()}
          >
            <RefreshCw className={items.isFetching ? "animate-spin" : undefined} />
          </Button>
        </div>

        <div className="h-[min(420px,55vh)] overflow-y-auto">
          {cwd === null ? (
            <p className="px-4 py-8 text-center text-xs text-muted-foreground">
              Pick a session to see its repository's {kind === "issues" ? "issues" : "pull requests"}.
            </p>
          ) : items.isPending ? (
            <p className="px-4 py-8 text-center text-xs text-muted-foreground">Reading from GitHub…</p>
          ) : items.isError ? (
            <p className="px-4 py-8 text-center text-xs text-muted-foreground">{String(items.error)}</p>
          ) : items.data.length === 0 ? (
            <p className="px-4 py-8 text-center text-xs text-muted-foreground">
              No {stateLabel(state).toLowerCase()} {kind === "issues" ? "issues" : "pull requests"}.
            </p>
          ) : (
            items.data.map((item) => (
              <ItemRow
                key={item.number}
                item={item}
                kind={kind}
                fetchedAt={items.dataUpdatedAt}
                onOpen={() => openItem(item)}
              />
            ))
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
