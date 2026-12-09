import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import {
  ArrowLeft,
  CircleAlert,
  CircleDot,
  ExternalLink,
  FolderGit2,
  GitPullRequest,
  Lock,
  Plus,
  RefreshCw,
  Terminal,
} from "lucide-react";
import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { toast } from "sonner";

import { initialNewSession } from "@/composer/controls.logic";
import { messageOf } from "@/lib/errors";
import { cn } from "@/lib/utils";
import { usePlatform } from "@/platform/usePlatform";
import type { GithubKind } from "@/protocol/GithubKind";
import type { GithubItem } from "@/protocol/GithubItem";
import type { GithubPage } from "@/protocol/GithubPage";
import { api } from "@/runtime/api";
import { useSelection } from "@/runtime/selection";
import { useAppStore } from "@/runtime/store";
import { useShellLayout } from "@/shell/layout";
import { useShellView } from "@/shell/view";
import { useTerminals, preferredCwd } from "@/terminal/tabs.logic";
import { Button } from "@/ui/button";
import { Panel } from "@/ui/panel";

import { githubCheckout, githubComment, githubDetail, githubItems, githubRepo } from "./client";
import { GithubDetailColumn } from "./GithubDetail";
import { GithubList, LIST_WIDTH } from "./GithubList";
import {
  agentPrompt,
  ghPhase,
  initialQuery,
  itemsParams,
  listQuery,
  type AgentAction,
  type ListQuery,
  type QueryAction,
} from "./pane.logic";
import { EmptyState } from "./parts";

/**
 * The GitHub pane: the repository of the selected session's folder, its issues and pull requests, and one item's
 * conversation. It fills the right sidebar, as it did in the old app: a bar naming the repository over the list
 * column, and the detail beside it when there is room, stacked behind a Back button when there is not.
 *
 * Everything is read through the user's `gh`, so the pane draws what `gh` says: a machine without it, a login that
 * expired and a folder that is not a repository are three different screens with three different fixes.
 */

const WIDE = 860;

export function GithubView() {
  const closeGithub = useShellView((state) => state.closeGithub);
  const openedFor = useShellView((state) => state.githubCwd);
  const threadId = useSelection((state) => state.threadId);
  const threads = useAppStore((state) => state.threads);
  const projects = useAppStore((state) => state.projects);
  const home = useAppStore((state) => state.welcome?.home ?? null);
  const harnesses = useAppStore((state) => state.harnesses);
  const platform = usePlatform();

  const threadCwd = threadId === null ? null : (threads[threadId]?.cwd ?? null);
  // The folder the pane was opened for wins: the old app's GitHub view never followed the selection, so browsing
  // issues in one repository stays there while another session is picked behind it.
  const cwd = openedFor ?? preferredCwd({ threadCwd, projects, home });
  const project = projects.find((candidate) => candidate.path === cwd) ?? null;
  const projectName = project?.name ?? folderName(cwd) ?? "GitHub";

  const [kind, setKind] = useState<GithubKind>("issues");
  const [queries, setQueries] = useState<Record<GithubKind, ListQuery>>({ issues: initialQuery("issues"), pulls: initialQuery("pulls") });
  // The item the detail column shows, with the folder it belongs to: a folder change is a different repository, so an
  // item opened in the old one reads as closed rather than as another repository's issue 12.
  const [opened, setOpened] = useState<{ item: GithubItem; cwd: string | null } | null>(null);

  const root = useRef<HTMLDivElement | null>(null);
  const width = useContainerWidth(root);
  const wide = width >= WIDE;

  // The pane takes the keyboard when it opens, so Escape works without a click first.
  useEffect(() => {
    root.current?.focus({ preventScroll: true });
  }, []);

  const query = queries[kind];
  const params = itemsParams(query);
  const client = useQueryClient();

  const repoQuery = useQuery({
    queryKey: ["github", "repo", cwd],
    queryFn: () => githubRepo(cwd ?? ""),
    enabled: cwd !== null,
    retry: false,
    staleTime: 60_000,
  });

  const listQueryResult = useQuery({
    queryKey: ["github", "items", cwd, params],
    queryFn: () => githubItems({ cwd: cwd ?? "", ...params }),
    enabled: cwd !== null && repoQuery.isSuccess,
    retry: false,
    // A filter change keeps the rows that were there on screen instead of flashing the skeleton.
    placeholderData: (previous) => previous,
  });

  const selected = opened !== null && opened.cwd === cwd ? opened.item : null;
  const setSelected = (item: GithubItem | null) => setOpened(item === null ? null : { item, cwd });

  const detailQuery = useQuery({
    queryKey: ["github", "detail", cwd, selected?.number],
    queryFn: () => githubDetail(cwd ?? "", selected?.number ?? 0),
    enabled: cwd !== null && repoQuery.isSuccess && selected !== null,
    retry: false,
  });

  const page = listQueryResult.data;
  // Both tab counts come from the pages already fetched, so a tab shows its count without asking GitHub again.
  const counts = countsOf(client, cwd, queries);
  // Every age in the pane is measured from when its answer arrived, not from the clock at this render.
  const now = listQueryResult.dataUpdatedAt;
  const detailNow = detailQuery.dataUpdatedAt || now;

  const dispatch = (action: QueryAction) => {
    if (action.type === "kind") {
      setKind(action.kind);
      setSelected(null);
      return;
    }
    setQueries((current) => ({ ...current, [kind]: listQuery(current[kind], action) }));
  };

  const refresh = () => {
    void repoQuery.refetch();
    void listQueryResult.refetch();
    if (selected !== null) void detailQuery.refetch();
  };

  const openUrl = (url: string) => {
    void platform?.openExternal(url).catch((error: unknown) => {
      toast.error("Cannot open that link", { description: messageOf(error) });
    });
  };

  const comment = async (body: string) => {
    if (cwd === null || selected === null) return;
    try {
      await githubComment(cwd, selected.number, body);
      await detailQuery.refetch();
    } catch (error) {
      toast.error("Could not post the comment", { description: messageOf(error) });
      throw error;
    }
  };

  const checkout = async () => {
    if (cwd === null || selected === null) return;
    try {
      const branch = await githubCheckout(cwd, selected.number);
      toast.success(branch === "" ? `Checked out #${selected.number}` : `Checked out ${branch}`);
      refresh();
    } catch (error) {
      toast.error("Could not check it out", { description: messageOf(error) });
    }
  };

  /** "Ask agent" starts a session in this folder with a prompt that names the item, then shows it. */
  const ask = async (action: AgentAction) => {
    if (cwd === null || selected === null) return;
    const target = initialNewSession({
      projects,
      threads: Object.values(threads),
      harnesses,
      preferredProjectId: project?.id ?? null,
    });
    if (target.harness === null) {
      toast.error("No harness can run", { description: "Enable one in Settings, or sign it in." });
      return;
    }
    try {
      const created = await api.createThread({
        cwd,
        harness: target.harness,
        model: target.model,
        effort: target.effort,
        permission: target.permission,
        prompt: agentPrompt(selected, action),
        attachments: [],
        parentId: null,
        side: false,
        worktree: false,
      });
      useSelection.getState().select(created.id);
      closeGithub();
    } catch (error) {
      toast.error("Could not start the session", { description: messageOf(error) });
    }
  };

  const openTerminal = () => {
    if (cwd === null) return;
    useTerminals.getState().add(cwd);
    if (!useShellLayout.getState().terminalOpen) useShellLayout.getState().toggleTerminal();
  };

  const newItem = () => {
    const url = repoQuery.data?.repo.url;
    if (url === undefined || url === "") return;
    openUrl(kind === "issues" ? `${url}/issues/new` : `${url}/compare`);
  };

  const item = detailQuery.data?.item ?? selected;
  const phaseError = repoQuery.isError ? repoQuery.error : null;

  return (
    <div
      ref={root}
      tabIndex={-1}
      onKeyDown={(event) => {
        // Escape steps back one level, as it did in the old app: the open item first, then the pane itself.
        if (event.key !== "Escape") return;
        if (selected !== null) setSelected(null);
        else closeGithub();
      }}
      className="flex h-full min-h-0 flex-col bg-background p-[var(--panel-gap)] outline-none"
    >
      <Panel className="min-h-0 flex-1">
        <div className="flex h-8 shrink-0 items-center gap-1.5 border-b border-border px-1.5">
          <IconButton label="Back to the session" onClick={closeGithub}>
            <ArrowLeft size={14} />
          </IconButton>
          <span className="truncate text-[12.5px] font-medium text-foreground">GitHub · {projectName}</span>
        </div>
        <div className="flex min-h-[46px] flex-wrap items-center gap-x-2 gap-y-1 px-3 py-1.5">
          <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
            {repoQuery.data?.info.private ? <Lock aria-hidden size={14} /> : <FolderGit2 aria-hidden size={14} />}
            <span className="truncate text-[13px] font-semibold text-foreground">
              {repoQuery.data === undefined ? projectName : repoQuery.data.repo.owner + "/" + repoQuery.data.repo.name}
            </span>
          </span>
          <span aria-hidden className="h-[18px] w-px shrink-0 bg-border" />
          <div className="flex items-center gap-1.5">
            <KindTab
              kind="issues"
              active={kind === "issues"}
              count={counts.issues?.open}
              glyph={<CircleDot aria-hidden size={13} />}
              onClick={() => dispatch({ type: "kind", kind: "issues" })}
            />
            <KindTab
              kind="pulls"
              active={kind === "pulls"}
              count={counts.pulls?.open}
              glyph={<GitPullRequest aria-hidden size={13} />}
              onClick={() => dispatch({ type: "kind", kind: "pulls" })}
            />
          </div>
          <div className="ml-auto flex shrink-0 items-center gap-1">
            <IconButton label="Refresh" onClick={refresh}>
              <RefreshCw size={14} className={cn(listQueryResult.isFetching && "animate-spin")} />
            </IconButton>
            <IconButton label="Open on GitHub" onClick={() => openUrl(repoQuery.data?.repo.url ?? "")} disabled={repoQuery.data === undefined}>
              <ExternalLink size={14} />
            </IconButton>
            <Button
              size="sm"
              onClick={newItem}
              disabled={repoQuery.data === undefined}
              title={kind === "issues" ? "New issue on GitHub" : "New pull request on GitHub"}
              className="ml-1 h-[26px] gap-1 px-2.5 text-[12px]"
            >
              <Plus size={13} />
              New
            </Button>
          </div>
        </div>

        <div className="flex min-h-0 flex-1 flex-col">
        {cwd === null ? (
          <EmptyState
            lead={<FolderGit2 size={17} />}
            title="No folder yet"
            text="Pick a session to see the issues and pull requests of its repository."
          />
        ) : repoQuery.isPending ? (
          <EmptyState
            lead={<RefreshCw size={17} className="animate-spin" />}
            title="Connecting to GitHub…"
            text={`Looking up the repository of ${projectName}.`}
          />
        ) : phaseError !== null ? (
          <PhaseState error={phaseError} project={projectName} onRetry={refresh} onOpenUrl={openUrl} onTerminal={openTerminal} />
        ) : (
          <div className="flex min-h-0 flex-1">
            {wide || selected === null ? (
              <div className={cn("min-h-0 min-w-0", wide ? "shrink-0 border-r border-border" : "flex-1")} style={wide ? { width: LIST_WIDTH } : undefined}>
                <GithubList
                  query={query}
                  page={page}
                  loading={listQueryResult.isPending}
                  error={listQueryResult.isError ? listQueryResult.error : null}
                  selected={selected?.number ?? null}
                  issuesEnabled={repoQuery.data?.info.issuesEnabled ?? null}
                  now={now}
                  onAction={dispatch}
                  onOpen={setSelected}
                />
              </div>
            ) : null}

            {item === null ? (
              wide ? (
                <div className="flex min-w-0 flex-1 items-center justify-center">
                  <EmptyState
                    lead={kind === "issues" ? <CircleDot size={17} /> : <GitPullRequest size={17} />}
                    title="Select an issue or pull request"
                    text="Search with GitHub syntax, e.g. is:open label:bug author:@me"
                  />
                </div>
              ) : null
            ) : (
              <div className="flex min-h-0 min-w-0 flex-1 flex-col">
                <GithubDetailColumn
                  item={item}
                  detail={detailQuery.data}
                  repo={repoQuery.data ?? null}
                  error={detailQuery.isError ? detailQuery.error : null}
                  fetching={detailQuery.isFetching && detailQuery.data !== undefined}
                  now={detailNow}
                  stacked={!wide}
                  onBack={() => setSelected(null)}
                  onOpenUrl={openUrl}
                  onComment={comment}
                  onAsk={(action) => void ask(action)}
                  onCheckout={() => void checkout()}
                />
              </div>
            )}
          </div>
        )}
        </div>
      </Panel>
    </div>
  );
}

function IconButton({
  label,
  onClick,
  disabled,
  children,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      disabled={disabled}
      className="inline-flex size-[22px] shrink-0 items-center justify-center rounded-[5px] text-muted-foreground transition-colors hover:bg-row-hover hover:text-foreground disabled:pointer-events-none disabled:opacity-50"
    >
      {children}
    </button>
  );
}

function KindTab({
  kind,
  active,
  count,
  glyph,
  onClick,
}: {
  kind: GithubKind;
  active: boolean;
  count: number | undefined;
  glyph: ReactNode;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      onClick={onClick}
      className={cn(
        "inline-flex h-[26px] items-center gap-1.5 rounded-[5px] border px-2.5 text-[12.5px] font-medium transition-colors",
        active
          ? "border-panel-border bg-secondary-hover text-foreground shadow-sm"
          : "border-transparent text-muted-foreground hover:text-foreground",
      )}
    >
      {glyph}
      {kind === "issues" ? "Issues" : "Pull requests"}
      {count === undefined ? null : (
        <span className="inline-flex h-4 min-w-[18px] items-center justify-center rounded-full bg-accent px-[5px] text-[10.5px] text-muted-foreground">
          {count}
        </span>
      )}
    </button>
  );
}

/** Why the repository could not be read, with the one thing that would fix it. */
function PhaseState({
  error,
  project,
  onRetry,
  onOpenUrl,
  onTerminal,
}: {
  error: unknown;
  project: string;
  onRetry: () => void;
  onOpenUrl: (url: string) => void;
  onTerminal: () => void;
}) {
  const phase = ghPhase(error);
  const retry = (
    <Button variant="outline" size="sm" onClick={onRetry} className="h-[26px] px-2.5 text-[12px]">
      Try again
    </Button>
  );
  if (phase === "no-cli") {
    return (
      <EmptyState
        lead={<Terminal size={17} />}
        title="GitHub CLI not found"
        text="m4code talks to GitHub through the gh command-line tool, so it never handles your credentials. Install it from cli.github.com, then try again."
        actions={
          <>
            <Button size="sm" onClick={() => onOpenUrl("https://cli.github.com")} className="h-[26px] px-2.5 text-[12px]">
              Get GitHub CLI
            </Button>
            {retry}
          </>
        }
      />
    );
  }
  if (phase === "signed-out") {
    return (
      <EmptyState
        lead={<Lock size={17} />}
        title="Sign in to GitHub"
        text="The GitHub CLI is installed but not signed in. Run gh auth login in a terminal tab, then come back and press Try again."
        actions={
          <>
            <Button size="sm" onClick={onTerminal} className="h-[26px] px-2.5 text-[12px]">
              Open a terminal
            </Button>
            {retry}
          </>
        }
      />
    );
  }
  if (phase === "not-github") {
    return (
      <EmptyState
        lead={<FolderGit2 size={17} />}
        title="No GitHub repository here"
        text={`${project} has no remote that points to GitHub.`}
        actions={retry}
      />
    );
  }
  return (
    <EmptyState
      lead={<CircleAlert size={17} />}
      title="Could not load GitHub"
      text={messageOf(error)}
      actions={
        <Button size="sm" onClick={onRetry} className="h-[26px] px-2.5 text-[12px]">
          Try again
        </Button>
      }
    />
  );
}

/** The pane's own width: the layout turns at 860, so a resize has to be watched, not the window's. */
function useContainerWidth(ref: RefObject<HTMLDivElement | null>): number {
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const node = ref.current;
    if (node === null) return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry !== undefined) setWidth(entry.contentRect.width);
    });
    observer.observe(node);
    setWidth(node.getBoundingClientRect().width);
    return () => observer.disconnect();
  }, [ref]);
  return width;
}

/** The open and closed counts of the pages this client already holds, per tab. */
function countsOf(
  client: QueryClient,
  cwd: string | null,
  queries: Record<GithubKind, ListQuery>,
): Partial<Record<GithubKind, { open: number; closed: number }>> {
  const counts: Partial<Record<GithubKind, { open: number; closed: number }>> = {};
  for (const kind of ["issues", "pulls"] as const) {
    const page = client.getQueryData<GithubPage>(["github", "items", cwd, itemsParams(queries[kind])]);
    if (page !== undefined) counts[kind] = { open: page.open, closed: page.closed };
  }
  return counts;
}

function folderName(cwd: string | null): string | null {
  if (cwd === null) return null;
  const parts = cwd.split(/[\\/]/).filter((part) => part !== "");
  return parts[parts.length - 1] ?? null;
}
