import { useInfiniteQuery, useMutation, type InfiniteData, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import {
  CircleAlert,
  CircleDot,
  ExternalLink,
  FolderGit2,
  GitPullRequest,
  Lock,
  Plus,
  Terminal,
  X,
} from "lucide-react";
import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { toast } from "sonner";

import { RefreshButton } from "@/components/RefreshButton";
import { initialNewSession } from "@/composer/controls.logic";
import { messageOf } from "@/lib/errors";
import { cn } from "@/lib/utils";
import { usePlatform } from "@/platform/usePlatform";
import type { GithubDetail } from "@/protocol/GithubDetail";
import type { GithubItem } from "@/protocol/GithubItem";
import type { GithubKind } from "@/protocol/GithubKind";
import type { GithubPage } from "@/protocol/GithubPage";
import { activeSessionHostId, api } from "@/runtime/api";
import { useSelection } from "@/runtime/selection";
import { useAppStore } from "@/runtime/store";
import { readSetting } from "@/settings/settings.logic";
import { useShellLayout } from "@/shell/layout";
import { openTerminalIn, preferredCwd } from "@/terminal/tabs.logic";
import { Button } from "@/ui/button";
import { Spinner } from "@/ui/spinner";

import { githubCheckout, githubComment, githubDetail, githubItems, githubRepo, githubSetState } from "./client";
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
import { EmptyState, PaneTab } from "./parts";

const WIDE = 860;

export function GithubView() {
  const split = useShellLayout((s) => (s.split?.kind === "github" ? s.split : null));
  const requestedRepo = split?.repo ?? null;
  const threadId = useSelection((s) => s.threadId);
  const threadCwd = useAppStore((s) => (threadId === null ? null : (s.threads[threadId]?.cwd ?? null)));
  const owner = useAppStore((s) => s.activeSessionHostId);
  const hostId = owner ?? activeSessionHostId();
  // The folder and the connection must belong to the same desktop: the fallback folder comes from the host the
  // pane talks to, not from the merged project list, which can lead with another desktop's folder.
  const env = useAppStore((s) => (hostId !== null ? s.environments[hostId] : undefined));
  const fallbackCwd = preferredCwd({
    threadCwd,
    projects: env?.projects ?? [],
    home: env?.welcome?.home ?? null,
  });
  // The folder the pane was opened in belongs to the host that was active then; remember the pairing so a host
  // change drops the old desktop's folder instead of pairing its path with the new host's connection.
  const splitCwd = split?.cwd ?? null;
  const [folder, setFolder] = useState<{ hostId: string | null; cwd: string | null }>({ hostId, cwd: splitCwd });
  if (folder.cwd !== splitCwd) setFolder({ hostId, cwd: splitCwd });
  const cwd = folder.hostId === hostId && folder.cwd !== null ? folder.cwd : fallbackCwd;
  return <RepositoryPane key={JSON.stringify([hostId, cwd, requestedRepo])} cwd={cwd} hostId={hostId} requestedRepo={requestedRepo} threadId={threadCwd === cwd ? threadId : null} />;
}

function RepositoryPane({ cwd, hostId, threadId, requestedRepo }: { cwd: string | null; hostId: string | null; threadId: string | null; requestedRepo: string | null }) {
  const attach = (id: string, target: GithubItem) => {
    const store = useAppStore.getState();
    const settings = hostId ? store.environments[hostId]?.settings : store.settings;
    const off = readSetting(settings ?? null, "m4code_tools_off");
    if (Array.isArray(off) && off.includes("github")) return;
    void api.attachGithub(id, {
      repo: requestedRepo, pull: target.kind === "pulls", number: target.number, title: target.title, state: target.state,
    }, hostId).catch((error: unknown) => {
      toast.error("Could not attach the GitHub item", { description: messageOf(error) });
    });
  };
  const closeGithub = useShellLayout((s) => s.closeSplit);
  const requestedItem = useShellLayout((s) => s.split?.kind === "github" ? s.split.item ?? null : null);
  const projects = useAppStore((s) => s.projects);
  const harnesses = useAppStore((s) => s.harnesses);
  const platform = usePlatform();
  const project = projects.find((c) => c.path === cwd) ?? null;
  const projectName = project?.name ?? cwd?.split(/[\\/]/).filter(Boolean).at(-1) ?? "GitHub";

  const [kind, setKind] = useState<GithubKind>(() => (requestedItem?.pull ? "pulls" : "issues"));
  const [queries, setQueries] = useState<Record<GithubKind, ListQuery>>({
    issues: initialQuery("issues"),
    pulls: initialQuery("pulls"),
  });
  const [selected, setOpened] = useState<GithubItem | null>(null);
  const [directNumber, setDirectNumber] = useState(requestedItem?.number ?? null);
  const [lastRequested, setLastRequested] = useState(requestedItem);
  if (lastRequested !== requestedItem) {
    setLastRequested(requestedItem);
    if (requestedItem) {
      setKind(requestedItem.pull ? "pulls" : "issues");
      setOpened(null);
      setDirectNumber(requestedItem.number);
    }
  }

  const root = useRef<HTMLDivElement | null>(null);
  const wide = useIsWide(root, WIDE);
  useEffect(() => {
    root.current?.focus({ preventScroll: true });
  }, []);

  const query = queries[kind];
  const params = itemsParams(query);
  const client = useQueryClient();

  const repoQuery = useQuery({
    queryKey: ["github", "repo", hostId, cwd, requestedRepo],
    queryFn: () => githubRepo(cwd ?? "", hostId, requestedRepo),
    enabled: cwd !== null,
    retry: false,
    staleTime: 60_000,
  });

  const listQueryResult = useInfiniteQuery({
    queryKey: ["github", "items", hostId, cwd, requestedRepo, params],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => githubItems({ cwd: cwd ?? "", ...params, after: pageParam }, hostId, requestedRepo),
    getNextPageParam: (last, _pages, _param, params) => last.next && !params.includes(last.next) ? last.next : undefined,
    enabled: cwd !== null && repoQuery.isSuccess,
    retry: false,
    staleTime: 30_000,
  });

  const activeNumber = selected?.number ?? directNumber;
  const setSelected = (item: GithubItem | null) => {
    setOpened(item);
    setDirectNumber(null);
  };

  const detailQuery = useInfiniteQuery({
    queryKey: ["github", "detail", hostId, cwd, requestedRepo, activeNumber],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => githubDetail(cwd ?? "", activeNumber ?? 0, hostId, requestedRepo, pageParam),
    getNextPageParam: (last) => last.next ?? undefined,
    enabled: cwd !== null && repoQuery.isSuccess && activeNumber !== null,
    retry: false,
    staleTime: 30_000,
  });

  const pages = listQueryResult.data?.pages;
  const page = pages && {
    ...pages[0],
    items: [...new Map(pages.flatMap((p) => p.items).map((item) => [item.number, item])).values()],
    next: listQueryResult.hasNextPage ? pages.at(-1)?.next ?? null : null,
  };
  const counts = countsOf(client, hostId, cwd, requestedRepo, queries);
  const now = listQueryResult.dataUpdatedAt;
  const detailNow = detailQuery.dataUpdatedAt || now;
  // The conversation across every loaded page: one timeline, the first page's item and files, and the last
  // page's cursor while more activity exists.
  const detailPages = detailQuery.data?.pages;
  const detail = detailPages && {
    ...detailPages[0],
    timeline: detailPages.flatMap((entry) => entry.timeline),
    next: detailPages.at(-1)?.next ?? null,
  };
  const item = detail?.item ?? selected;

  const dispatch = (action: QueryAction) => {
    if (action.type === "kind") {
      setKind(action.kind);
      setSelected(null);
    } else {
      setQueries((cur) => ({ ...cur, [kind]: listQuery(cur[kind], action) }));
    }
  };

  const refresh = () =>
    Promise.all([repoQuery.refetch(), listQueryResult.refetch(), ...(activeNumber !== null ? [detailQuery.refetch()] : [])]);

  const openUrl = (url: string) => {
    void platform?.openExternal(url).catch((error: unknown) => {
      toast.error("Cannot open that link", { description: messageOf(error) });
    });
  };

  const comment = async (body: string) => {
    if (cwd === null || item === null) return;
    try {
      await githubComment(cwd, item.number, body, hostId, requestedRepo);
      if (threadId) attach(threadId, item);
      toast.success(`Comment posted on #${item.number}`);
      await invalidateItem(item.number);
    } catch (error) {
      toast.error("Could not post the comment", { description: messageOf(error) });
      throw error;
    }
  };

  const invalidateItem = (number: number) => Promise.all([
    client.invalidateQueries({ queryKey: ["github", "detail", hostId, cwd, requestedRepo, number] }),
    client.invalidateQueries({ queryKey: ["github", "items", hostId, cwd, requestedRepo] }),
  ]);

  const action = useMutation({
    mutationFn: async ({ target, operation }: { target: GithubItem; operation: "checkout" | "close" | "reopen" }) => {
      if (!cwd) throw new Error("No repository selected.");
      if (operation === "checkout") {
        const branch = await githubCheckout(cwd, target.number, hostId);
        if (threadId) attach(threadId, target);
        toast.success(branch ? `Checked out ${branch}` : `Checked out #${target.number}`);
        await client.invalidateQueries({ queryKey: ["github", "repo", hostId, cwd, requestedRepo] });
        return;
      }
      const open = operation === "reopen";
      await githubSetState(cwd, target.number, target.kind === "pulls", open, hostId);
      if (threadId) attach(threadId, { ...target, state: open ? "open" : "closed" });
      client.setQueryData<InfiniteData<GithubDetail>>(["github", "detail", hostId, cwd, requestedRepo, target.number], (old) =>
        old && {
          ...old,
          pages: old.pages.map((entry) => ({
            ...entry,
            item: { ...entry.item, state: open ? "open" : "closed", notPlanned: false },
          })),
        },
      );
      toast.success(`${open ? "Reopened" : "Closed"} #${target.number}`);
      await invalidateItem(target.number);
    },
    onError: (error, { operation, target }) => {
      const verb = operation === "checkout" ? "check out" : operation;
      toast.error(`Could not ${verb} #${target.number}`, { description: messageOf(error) });
    },
  });

  const ask = async (action: AgentAction) => {
    if (cwd === null || item === null) return;
    const store = useAppStore.getState();
    // The session starts on this pane's host, so the harnesses, projects and defaults are that desktop's, not
    // the primary one's.
    const env = hostId !== null ? store.environments[hostId] : undefined;
    const target = initialNewSession({
      projects: env?.projects ?? projects,
      threads: env ? Object.values(env.threads) : Object.values(store.threads),
      harnesses: env?.harnesses ?? harnesses,
      preferredProjectId: project?.id ?? null,
      permission: readSetting(env ? env.settings : store.settings, "new_session.permission_mode"),
    });
    if (target.harness === null) {
      return void toast.error("No harness can run", { description: "Enable one in Settings, or sign it in." });
    }
    try {
      const created = await api.createThread({
        cwd,
        harness: target.harness,
        model: target.model,
        effort: target.effort,
        permission: target.permission,
        prompt: agentPrompt(item, action),
        attachments: [],
        parentId: null,
        side: false,
        worktree: false,
      }, hostId);
      attach(created.id, item);
      useSelection.getState().select(created.id);
      closeGithub();
    } catch (error) {
      toast.error("Could not start the session", { description: messageOf(error) });
    }
  };

  const newItem = () => {
    const url = repoQuery.data?.repo.url;
    if (url) openUrl(kind === "issues" ? `${url}/issues/new` : `${url}/compare`);
  };

  return (
    <div
      ref={root}
      tabIndex={-1}
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        // Escape inside a field (the comment editor) belongs to the field: closing the detail here would discard
        // the unsent draft with it.
        const target = e.target as HTMLElement | null;
        if (target !== null && (target.tagName === "TEXTAREA" || target.tagName === "INPUT" || target.isContentEditable)) return;
        if (e.defaultPrevented) return;
        if (activeNumber !== null) setSelected(null);
        else closeGithub();
      }}
      className="flex h-full min-h-0 flex-col overflow-hidden bg-card outline-none"
    >
      <header className="@container shrink-0 bg-card-header">
        <div className="flex items-center gap-1 px-2.5 pt-1">
          <button
            type="button"
            disabled={!repoQuery.data}
            title={repoQuery.data ? `Open ${repoQuery.data.repo.owner}/${repoQuery.data.repo.name} on GitHub` : "Open repository on GitHub"}
            onClick={() => openUrl(repoQuery.data?.repo.url ?? "")}
            className="group mr-auto flex min-w-0 items-center gap-1.5 text-[13px] text-muted-foreground enabled:hover:text-foreground"
          >
            {repoQuery.data?.info.private ? <Lock aria-hidden size={15} /> : <FolderGit2 aria-hidden size={15} />}
            <span className="flex min-w-0 items-center gap-1 group-hover:underline">
              {repoQuery.data && <span className="flex min-w-0 items-center gap-1 @max-[365px]:sr-only"><span className="truncate">{repoQuery.data.repo.owner}</span> /</span>}
              <strong className="truncate font-medium text-foreground">{repoQuery.data?.repo.name ?? projectName}</strong>
            </span>
            {repoQuery.data && <ExternalLink aria-hidden size={12} className="shrink-0" />}
          </button>
          <RefreshButton
            label="Refresh"
            onRefresh={refresh}
            busy={repoQuery.isFetching || listQueryResult.isFetching || detailQuery.isFetching}
            className="size-7 rounded-md"
          />
          <Button
            size="sm"
            variant="secondary"
            onClick={newItem}
            disabled={!repoQuery.data}
            title={kind === "issues" ? "New issue on GitHub" : "New pull request on GitHub"}
            className="h-7 gap-1 text-[13px]"
          >
            <Plus aria-hidden size={14} />
            {kind === "issues" ? "New issue" : "New pull request"}
          </Button>
          <div className="max-md:hidden">
            <IconButton label="Close GitHub pane" onClick={closeGithub}>
              <X size={14} />
            </IconButton>
          </div>
        </div>
        <div role="group" aria-label="Repository" className="flex items-center gap-1 overflow-x-auto px-1.5 py-1">
          <PaneTab active={kind === "issues"} count={counts.issues?.open} onClick={() => dispatch({ type: "kind", kind: "issues" })}>
            <CircleDot aria-hidden /> Issues
          </PaneTab>
          <PaneTab active={kind === "pulls"} count={counts.pulls?.open} onClick={() => dispatch({ type: "kind", kind: "pulls" })}>
            <GitPullRequest aria-hidden /> Pull requests
          </PaneTab>
        </div>
      </header>

      <div className="flex min-h-0 flex-1 flex-col">
        {cwd === null ? (
          <EmptyState
            lead={<FolderGit2 size={17} />}
            title="No folder yet"
            text="Pick a session to see the issues and pull requests of its repository."
          />
        ) : repoQuery.isPending ? (
          <EmptyState
            lead={<Spinner className="size-[17px]" />}
            title="Connecting to GitHub…"
            text={`Looking up the repository of ${projectName}.`}
          />
        ) : repoQuery.isError ? (
          <PhaseState
            error={repoQuery.error}
            project={projectName}
            onRetry={refresh}
            onOpenUrl={openUrl}
            onTerminal={() => openTerminalIn(cwd)}
          />
        ) : (
          <div className="flex min-h-0 flex-1">
            {(wide || activeNumber === null) && (
              <div
                className={cn("min-h-0 min-w-0", wide ? "shrink-0 bg-card-header/40" : "flex-1")}
                style={wide ? { width: LIST_WIDTH } : undefined}
              >
                <GithubList
                  query={query}
                  page={page}
                  loadingMore={listQueryResult.isFetchingNextPage}
                  onLoadMore={() => void listQueryResult.fetchNextPage({ cancelRefetch: false })}
                  loading={listQueryResult.isPending}
                  error={listQueryResult.isError ? listQueryResult.error : null}
                  selected={activeNumber}
                  issuesEnabled={repoQuery.data?.info.issuesEnabled ?? null}
                  now={now}
                  onAction={dispatch}
                  onOpen={(target) => {
                    setSelected(target);
                    if (threadId) attach(threadId, target);
                  }}
                />
              </div>
            )}

            {item !== null ? (
              <div className="flex min-h-0 min-w-0 flex-1 flex-col">
                <GithubDetailColumn
                  key={item.number}
                  item={item}
                  detail={detail}
                  repo={repoQuery.data ?? null}
                  error={detailQuery.isError ? detailQuery.error : null}
                  fetching={detailQuery.isFetching && detail !== undefined}
                  now={detailNow}
                  stacked={!wide}
                  onBack={() => setSelected(null)}
                  onOpenUrl={openUrl}
                  onComment={comment}
                  onLoadMore={detail?.next != null ? () => void detailQuery.fetchNextPage({ cancelRefetch: false }) : undefined}
                  loadingMore={detailQuery.isFetchingNextPage}
                  onAsk={requestedRepo ? undefined : (action) => void ask(action)}
                  pending={action.isPending && action.variables.target.number === item.number ? action.variables.operation : null}
                  onAction={requestedRepo ? undefined : (operation) => action.mutate({ target: item, operation })}
                />
              </div>
            ) : activeNumber !== null && detailQuery.isPending ? (
              <div className="flex min-w-0 flex-1 items-center justify-center">
                <EmptyState
                  lead={<Spinner className="size-[17px]" />}
                  title={`Loading #${activeNumber}…`}
                  text="Fetching item details from GitHub."
                />
              </div>
            ) : activeNumber !== null && detailQuery.isError ? (
              <div className="flex min-w-0 flex-1 items-center justify-center">
                <EmptyState
                  lead={<CircleDot size={17} />}
                  title={`Could not load #${activeNumber}`}
                  text={messageOf(detailQuery.error)}
                  actions={
                    <>
                      <Button size="sm" variant="outline" onClick={() => void detailQuery.refetch()}>
                        Retry
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => setSelected(null)}>
                        Back to list
                      </Button>
                    </>
                  }
                />
              </div>
            ) : wide ? (
              <div className="flex min-w-0 flex-1 items-center justify-center">
                <EmptyState
                  lead={kind === "issues" ? <CircleDot size={17} /> : <GitPullRequest size={17} />}
                  title="Select an issue or pull request"
                  text="Search with GitHub syntax, e.g. is:open label:bug author:@me"
                />
              </div>
            ) : null}
          </div>
        )}
      </div>
    </div>
  );
}

function IconButton({ label, onClick, disabled, children }: { label: string; onClick: () => void; disabled?: boolean; children: ReactNode }) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      aria-label={label}
      title={label}
      onClick={onClick}
      disabled={disabled}
      className="size-6 rounded-[5px] text-muted-foreground hover:text-foreground"
    >
      {children}
    </Button>
  );
}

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
  const btnCls = "h-[26px] px-2.5 text-[13px]";
  const retry = (
    <Button variant={phase === "failed" ? "default" : "outline"} size="sm" onClick={onRetry} className={btnCls}>
      Try again
    </Button>
  );
  const configs = {
    "no-cli": {
      lead: <Terminal size={17} />,
      title: "GitHub CLI not found",
      text: "m4code talks to GitHub through the gh command-line tool, so it never handles your credentials. Install it from cli.github.com, then try again.",
      primary: { label: "Get GitHub CLI", onClick: () => onOpenUrl("https://cli.github.com") },
    },
    "signed-out": {
      lead: <Lock size={17} />,
      title: "Sign in to GitHub",
      text: "The GitHub CLI is installed but not signed in. Run gh auth login in a terminal tab, then come back and press Try again.",
      primary: { label: "Open a terminal", onClick: onTerminal },
    },
    "not-github": {
      lead: <FolderGit2 size={17} />,
      title: "No GitHub repository here",
      text: `${project} has no remote that points to GitHub.`,
      primary: null,
    },
    failed: {
      lead: <CircleAlert size={17} />,
      title: "Could not load GitHub",
      text: messageOf(error),
      primary: null,
    },
  } as const;
  const cfg = configs[phase];
  return (
    <EmptyState
      lead={cfg.lead}
      title={cfg.title}
      text={cfg.text}
      actions={
        <>
          {cfg.primary && (
            <Button size="sm" onClick={cfg.primary.onClick} className={btnCls}>
              {cfg.primary.label}
            </Button>
          )}
          {retry}
        </>
      }
    />
  );
}

function useIsWide(ref: RefObject<HTMLDivElement | null>, threshold: number): boolean {
  const [wide, setWide] = useState(false);
  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    const check = (w: number) => setWide((prev) => (prev === (w >= threshold) ? prev : w >= threshold));
    const observer = new ResizeObserver((entries) => entries[0] && check(entries[0].contentRect.width));
    observer.observe(node);
    check(node.getBoundingClientRect().width);
    return () => observer.disconnect();
  }, [ref, threshold]);
  return wide;
}

function countsOf(
  client: QueryClient,
  hostId: string | null,
  cwd: string | null,
  repo: string | null,
  queries: Record<GithubKind, ListQuery>,
): Partial<Record<GithubKind, { open: number; closed: number }>> {
  const counts: Partial<Record<GithubKind, { open: number; closed: number }>> = {};
  for (const kind of ["issues", "pulls"] as const) {
    const page = client.getQueryData<InfiniteData<GithubPage>>(["github", "items", hostId, cwd, repo, itemsParams(queries[kind])])?.pages[0];
    if (page) counts[kind] = { open: page.open, closed: page.closed };
  }
  return counts;
}
