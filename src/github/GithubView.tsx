import { useInfiniteQuery, useMutation, type InfiniteData, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  CircleAlert,
  CircleDot,
  FolderGit2,
  GitPullRequest,
  Lock,
  Plus,
  Terminal,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { toast } from "sonner";

import { RefreshButton } from "@/components/RefreshButton";
import { TitleAndBodyDialog } from "@/components/TitleAndBodyDialog";
import { initialNewSession } from "@/composer/controls.logic";
import { CreatePullRequest } from "@/context/CreatePullRequest";
import { useNarrow } from "@/hooks/useMediaQuery";
import { useBackCloses } from "@/lib/backEntries";
import { messageOf } from "@/lib/errors";
import { takesTyping } from "@/lib/typing";
import { cn } from "@/lib/utils";
import { usePlatform } from "@/platform/usePlatform";
import type { GithubChange } from "@/protocol/GithubChange";
import type { GithubItem } from "@/protocol/GithubItem";
import type { GithubKind } from "@/protocol/GithubKind";
import type { GithubPage } from "@/protocol/GithubPage";
import { activeSessionHostId, api } from "@/runtime/api";
import { useSelection } from "@/runtime/selection";
import { useAppStore } from "@/runtime/store";
import { readSetting } from "@/settings/settings.logic";
import { useShellLayout } from "@/shell/layout";
import { openTerminalIn, preferredCwd } from "@/terminal/tabs.logic";
import { Button, IconButton } from "@/ui/button";
import { Spinner } from "@/ui/spinner";

import { githubChange, githubCheckout, githubChoices, githubCreateIssue, githubDetail, githubItems, githubRepo } from "./client";
import { changeWords } from "./detail/detail.logic";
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
  const attach = useCallback((id: string, target: Pick<GithubItem, "kind" | "number" | "title" | "state">) => {
    const store = useAppStore.getState();
    const settings = hostId ? store.environments[hostId]?.settings : store.settings;
    const off = readSetting(settings ?? null, "m4code_tools_off");
    if (Array.isArray(off) && off.includes("github")) return;
    void api.attachGithub(id, {
      repo: requestedRepo, pull: target.kind === "pulls", number: target.number, title: target.title, state: target.state,
    }, hostId).catch((error: unknown) => {
      toast.error("Could not attach the GitHub item", { description: messageOf(error) });
    });
  }, [hostId, requestedRepo]);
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
  const [creating, setCreating] = useState<GithubKind | null>(null);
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
  const narrow = useNarrow();
  useEffect(() => {
    root.current?.focus({ preventScroll: true });
  }, []);

  const query = queries[kind];
  const params = itemsParams(query);
  const client = useQueryClient();
  /** Everything read here is kept under the desktop, the folder and the repository asked for. */
  const keyOf = (what: "repo" | "items" | "detail" | "choices", ...rest: unknown[]) => ["github", what, hostId, cwd, requestedRepo, ...rest];

  const repoQuery = useQuery({
    queryKey: keyOf("repo"),
    queryFn: () => githubRepo(cwd ?? "", hostId, requestedRepo),
    enabled: cwd !== null,
    retry: false,
    staleTime: 60_000,
  });

  const listQueryResult = useInfiniteQuery({
    queryKey: keyOf("items", params),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => githubItems({ cwd: cwd ?? "", ...params, after: pageParam }, hostId, requestedRepo),
    getNextPageParam: (last, _pages, _param, params) => last.next && !params.includes(last.next) ? last.next : undefined,
    enabled: cwd !== null && repoQuery.isSuccess,
    retry: false,
    staleTime: 30_000,
  });

  const choicesQuery = useQuery({
    queryKey: keyOf("choices"),
    queryFn: () => githubChoices(cwd ?? "", hostId, requestedRepo),
    enabled: cwd !== null && repoQuery.isSuccess,
    retry: false,
    staleTime: 5 * 60_000,
  });

  const activeNumber = selected?.number ?? directNumber;
  const setSelected = (item: GithubItem | null) => {
    setOpened(item);
    setDirectNumber(null);
  };
  const onOpenItem = useCallback((target: GithubItem) => {
    setOpened(target);
    setDirectNumber(null);
    if (threadId) attach(threadId, target);
  }, [threadId, attach]);

  // The number is available even while an item opened from a link is still loading.
  useBackCloses(narrow && activeNumber !== null, () => setSelected(null));

  const detailQuery = useInfiniteQuery({
    queryKey: keyOf("detail", activeNumber),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => githubDetail(cwd ?? "", activeNumber ?? 0, hostId, requestedRepo, pageParam),
    getNextPageParam: (last) => last.next ?? undefined,
    enabled: cwd !== null && repoQuery.isSuccess && activeNumber !== null,
    retry: false,
    staleTime: 30_000,
    // GitHub works out whether a pull request can merge after it is first asked, usually
    // within seconds, and checks finish on their own.
    refetchInterval: ({ state }) => {
      const first = state.data?.pages[0];
      if (!first?.pr || first.item.state !== "open") return false;
      return first.pr.mergeable === "UNKNOWN" && state.dataUpdateCount < 10 ? 4_000 : first.item.checks === "PENDING" ? 30_000 : false;
    },
  });

  const pages = listQueryResult.data?.pages;
  const hasNextPage = listQueryResult.hasNextPage;
  const page = useMemo(() => pages && {
    ...pages[0],
    items: [...new Map(pages.flatMap((p) => p.items).map((item) => [item.number, item])).values()],
    next: hasNextPage ? pages.at(-1)?.next ?? null : null,
  }, [pages, hasNextPage]);
  /** How many are open in each tab, for the search it was last on. */
  const openCount = (kind: GithubKind) =>
    client.getQueryData<InfiniteData<GithubPage>>(keyOf("items", itemsParams(queries[kind])))?.pages[0]?.open;
  const now = listQueryResult.dataUpdatedAt;
  const detailNow = detailQuery.dataUpdatedAt || now;
  // The conversation across every loaded page: one timeline, the first page's item and files, and the last
  // page's cursor while more activity exists.
  const detailPages = detailQuery.data?.pages;
  const detail = useMemo(() => detailPages && {
    ...detailPages[0],
    timeline: detailPages.flatMap((entry) => entry.timeline),
    next: detailPages.at(-1)?.next ?? null,
  }, [detailPages]);
  const item = detail?.item ?? selected;

  const showKind = (next: GithubKind) => {
    setKind(next);
    setSelected(null);
  };

  const refresh = () =>
    Promise.all([repoQuery.refetch(), listQueryResult.refetch(), ...(activeNumber !== null ? [detailQuery.refetch()] : [])]);

  const openUrl = (url: string) => {
    void platform?.openExternal(url).catch((error: unknown) => {
      toast.error("Cannot open that link", { description: messageOf(error) });
    });
  };

  const invalidateItem = (number: number) => Promise.all([
    client.invalidateQueries({ queryKey: keyOf("detail", number) }),
    client.invalidateQueries({ queryKey: keyOf("items") }),
  ]);

  const changing = useMutation({
    mutationFn: async ({ target, change }: { target: GithubItem; change: GithubChange }) => {
      if (cwd === null) throw new Error("No repository selected.");
      await githubChange(cwd, target.number, change, hostId, requestedRepo);
      const state = change.type === "close" ? "closed" : change.type === "reopen" ? "open" : change.type === "merge" ? "merged" : target.state;
      if (threadId) attach(threadId, { ...target, state });
      await invalidateItem(target.number);
    },
    onSuccess: (_, { target, change }) => {
      const { done } = changeWords(change, target.number);
      if (done !== null) toast.success(done);
    },
    onError: (error, { target, change }) => {
      toast.error(changeWords(change, target.number).failed, { description: messageOf(error) });
      // GitHub may have refused because the item moved on; show it as it is now.
      void invalidateItem(target.number);
    },
  });
  const change = (target: GithubItem, change: GithubChange) =>
    changing.mutateAsync({ target, change }).then(() => true, () => false);

  const checkout = useMutation({
    mutationFn: async (target: GithubItem) => {
      if (cwd === null) throw new Error("No repository selected.");
      const branch = await githubCheckout(cwd, target.number, hostId);
      if (threadId) attach(threadId, target);
      toast.success(branch ? `Checked out ${branch}` : `Checked out #${target.number}`);
      await client.invalidateQueries({ queryKey: keyOf("repo") });
    },
    onError: (error, target) => toast.error(`Could not check out #${target.number}`, { description: messageOf(error) }),
  });

  const ask = async (action: AgentAction) => {
    if (cwd === null || item === null) return;
    const store = useAppStore.getState();
    // The session starts on this pane's host, so the harnesses, projects and defaults are that desktop's, not
    // the primary one's.
    const env = hostId !== null ? store.environments[hostId] : undefined;
    const targetSettings = env ? env.settings : store.settings;
    const target = initialNewSession({
      projects: env?.projects ?? projects,
      threads: env ? Object.values(env.threads) : Object.values(store.threads),
      harnesses: env?.harnesses ?? harnesses,
      preferredProjectId: project?.id ?? null,
      harness: readSetting(targetSettings, "harness"),
      model: readSetting(targetSettings, "new_session.model"),
      permission: readSetting(targetSettings, "new_session.permission_mode"),
    });
    if (target.harness === null) {
      return void toast.error("No agent can run", { description: "Enable one in Settings, or sign it in." });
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

  const repo = repoQuery.data;
  const branch = repo?.branch ?? null;
  const newItem = () => {
    if (!repo) return;
    // A pull request is opened from the branch the folder has out; without one GitHub asks which.
    if (kind === "issues" || (branch !== null && branch !== repo.info.defaultBranch)) setCreating(kind);
    else openUrl(`${repo.repo.url}/compare`);
  };
  const createIssue = async (title: string, body: string) => {
    try {
      const number = await githubCreateIssue(cwd ?? "", title, body, hostId, requestedRepo);
      if (threadId) attach(threadId, { kind: "issues", number, title, state: "open" });
      setOpened(null);
      setDirectNumber(number);
      void client.invalidateQueries({ queryKey: keyOf("items") });
      return true;
    } catch (error) {
      toast.error("Could not open the issue", { description: messageOf(error) });
      return false;
    }
  };

  // Beside an open item the narrow pane has no room for a second bar: the item's own carries these.
  const reading = !wide && item !== null;
  const controls = (
    <>
      <RefreshButton
        label="Refresh"
        onRefresh={refresh}
        busy={repoQuery.isFetching || listQueryResult.isFetching || detailQuery.isFetching}
        className="size-7"
      />
      <IconButton label="Close GitHub pane" onClick={closeGithub} className="size-7 max-md:hidden">
        <X aria-hidden className="size-4" />
      </IconButton>
    </>
  );

  return (
    <div
      ref={root}
      tabIndex={-1}
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        // Escape inside a field (the comment editor) belongs to the field: closing the detail here would discard
        // the unsent draft with it.
        if (takesTyping(e.target)) return;
        if (e.defaultPrevented) return;
        e.preventDefault();
        if (activeNumber !== null) setSelected(null);
        else closeGithub();
      }}
      className="flex h-full min-h-0 flex-col overflow-hidden bg-card outline-none"
    >
      {!reading && (
        <header className="@container shrink-0 bg-card-header">
          <div className="flex min-h-9 items-center gap-0.5 px-2">
            <div role="group" aria-label="Repository" className="flex min-w-0 items-center gap-0.5">
              <PaneTab active={kind === "issues"} count={openCount("issues")} onClick={() => showKind("issues")}>Issues</PaneTab>
              <PaneTab active={kind === "pulls"} count={openCount("pulls")} onClick={() => showKind("pulls")}>Pull requests</PaneTab>
            </div>
            <div className="flex min-w-0 flex-1 justify-end">
              {repo && (
                <Button variant="ghost" size="xs" onClick={() => openUrl(repo.repo.url)} title={`Open ${repo.repo.owner}/${repo.repo.name} on GitHub`}
                  className="min-w-0 shrink text-2sm font-normal text-subtle-foreground @max-[440px]:hidden">
                  {repo.info.private && <Lock aria-hidden />}
                  <span className="truncate">{repo.repo.name}</span>
                </Button>
              )}
            </div>
            <IconButton label={kind === "issues" ? "New issue" : "New pull request"} onClick={newItem} disabled={!repo} className="size-7">
              <Plus aria-hidden className="size-4" />
            </IconButton>
            {controls}
          </div>
          {requestedRepo && <p className="truncate px-4 pb-2 text-2sm text-subtle-foreground">{requestedRepo}</p>}
        </header>
      )}

      <div className="flex min-h-0 flex-1 flex-col">
        {cwd === null ? (
          <EmptyState
            lead={<FolderGit2 size={16} />}
            title="No folder yet"
            text="Pick a session to see the issues and pull requests of its repository."
          />
        ) : repoQuery.isPending ? (
          <EmptyState
            lead={<Spinner className="size-4" />}
            title="Connecting to GitHub…"
            text={`Looking up the repository of ${projectName}.`}
          />
        ) : repoQuery.isError ? (
          <PhaseState
            error={repoQuery.error}
            project={projectName}
            onRetry={() => void refresh()}
            onOpenUrl={openUrl}
            onTerminal={() => openTerminalIn(cwd)}
          />
        ) : (
          <div className="flex min-h-0 flex-1">
            {(wide || activeNumber === null) && (
              <div
                className={cn("min-h-0 min-w-0", wide ? "shrink-0 bg-card-header/30" : "flex-1")}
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
                  issuesEnabled={repo?.info.issuesEnabled ?? null}
                  choices={choicesQuery.data}
                  now={now}
                  onAction={(action) => setQueries((cur) => ({ ...cur, [kind]: listQuery(cur[kind], action) }))}
                  onOpen={onOpenItem}
                />
              </div>
            )}

            {item !== null ? (
              <div className="flex min-h-0 min-w-0 flex-1 flex-col">
                <GithubDetailColumn
                  key={item.number}
                  item={item}
                  detail={detail}
                  repo={repoQuery.data}
                  choices={choicesQuery.data}
                  error={detailQuery.isError ? detailQuery.error : null}
                  now={detailNow}
                  busy={changing.isPending || checkout.isPending}
                  onBack={wide ? undefined : () => setSelected(null)}
                  onOpenUrl={openUrl}
                  onChange={(next) => change(item, next)}
                  onCheckout={requestedRepo ? undefined : () => checkout.mutate(item)}
                  onLoadMore={detail?.next != null ? () => void detailQuery.fetchNextPage({ cancelRefetch: false }) : undefined}
                  loadingMore={detailQuery.isFetchingNextPage}
                  onAsk={requestedRepo ? undefined : (action) => void ask(action)}
                  controls={wide ? undefined : controls}
                />
              </div>
            ) : activeNumber !== null || wide ? (
              <div className="flex min-w-0 flex-1 items-center justify-center">
                {activeNumber === null ? (
                  <EmptyState
                    lead={kind === "issues" ? <CircleDot size={16} /> : <GitPullRequest size={16} />}
                    title="Select an issue or pull request"
                    text="Search with GitHub syntax, e.g. is:open label:bug author:@me"
                  />
                ) : detailQuery.isError ? (
                  <EmptyState
                    lead={<CircleDot size={16} />}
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
                ) : (
                  <EmptyState
                    lead={<Spinner className="size-4" />}
                    title={`Loading #${activeNumber}…`}
                    text="Fetching item details from GitHub."
                  />
                )}
              </div>
            ) : null}
          </div>
        )}
      </div>
      {creating === "issues" && (
        <TitleAndBodyDialog heading="New issue" description={repo ? `In ${repo.repo.owner}/${repo.repo.name}.` : ""}
          placeholder="What happens, and what should" onCreate={createIssue} onClose={() => setCreating(null)} />
      )}
      {creating === "pulls" && cwd !== null && branch !== null && (
        <CreatePullRequest cwd={cwd} hostId={hostId} branch={branch} threadId={threadId} title="" onClose={() => setCreating(null)} />
      )}
    </div>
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
  const configs = {
    "no-cli": {
      lead: <Terminal size={16} />,
      title: "GitHub CLI not found",
      text: "m4code talks to GitHub through the gh command-line tool, so it never handles your credentials. Install it from cli.github.com, then try again.",
      primary: { label: "Get GitHub CLI", onClick: () => onOpenUrl("https://cli.github.com") },
    },
    "signed-out": {
      lead: <Lock size={16} />,
      title: "Sign in to GitHub",
      text: "The GitHub CLI is installed but not signed in. Run gh auth login in a terminal tab, then come back and press Try again.",
      primary: { label: "Open a terminal", onClick: onTerminal },
    },
    "not-github": {
      lead: <FolderGit2 size={16} />,
      title: "No GitHub repository here",
      text: `${project} has no remote that points to GitHub.`,
      primary: null,
    },
    failed: {
      lead: <CircleAlert size={16} />,
      title: "Could not load GitHub",
      text: messageOf(error),
      primary: null,
    },
  } as const;
  const { primary, ...notice } = configs[phase];
  return (
    <EmptyState
      {...notice}
      actions={
        <>
          {primary && (
            <Button size="sm" onClick={primary.onClick}>
              {primary.label}
            </Button>
          )}
          <Button variant={phase === "failed" ? "default" : "outline"} size="sm" onClick={onRetry}>
            Try again
          </Button>
        </>
      }
    />
  );
}

function useIsWide(ref: RefObject<HTMLDivElement | null>, threshold: number): boolean {
  const [wide, setWide] = useState(
    () => typeof matchMedia === "function" && matchMedia(`(min-width: ${threshold}px)`).matches,
  );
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
