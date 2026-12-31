import { ArrowLeft, Bot, Ellipsis, ExternalLink } from "lucide-react";
import { useCallback, useMemo, useState, type ReactNode } from "react";

import { copyText } from "@/chat/actions";
import { cn } from "@/lib/utils";
import type { GithubChange } from "@/protocol/GithubChange";
import type { GithubChoices } from "@/protocol/GithubChoices";
import type { GithubDetail } from "@/protocol/GithubDetail";
import type { GithubItem } from "@/protocol/GithubItem";
import type { GithubRepo } from "@/protocol/GithubRepo";
import { Button, IconButton } from "@/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/ui/dropdown-menu";
import { Input } from "@/ui/input";
import { Spinner } from "@/ui/spinner";
import { Textarea } from "@/ui/textarea";

import { OpenItemProvider, useOpenItem, type OpenItem } from "./detail/actions";
import { Conversation } from "./detail/Conversation";
import { canDeleteBranch, quoted } from "./detail/detail.logic";
import { DeleteBranchDialog, Dock } from "./detail/Dock";
import { Properties } from "./detail/Properties";
import { Checks, Commits, Delta, Files } from "./detail/Tabs";
import { sendsOnEnter } from "./detail/WriteBox";
import { ListError } from "./GithubList";
import { agentActions, ago, stateStyle, type AgentAction } from "./pane.logic";
import { PaneTab, StatePill } from "./parts";

type Tab = "conversation" | "commits" | "files" | "checks";

/** One issue or pull request: a bar of its own, the item to read, and the dock with what to do about it. */
export function GithubDetailColumn({
  item,
  detail,
  repo,
  choices,
  error,
  now,
  busy,
  onBack,
  onOpenUrl,
  onChange,
  onCheckout,
  onLoadMore,
  loadingMore,
  onAsk,
  controls,
}: {
  item: GithubItem;
  detail: GithubDetail | undefined;
  repo: GithubRepo;
  choices: GithubChoices | undefined;
  error: unknown;
  now: number;
  busy: boolean;
  /** Back to the list, when the list is not beside it. */
  onBack?: () => void;
  onOpenUrl: (url: string) => void;
  onChange: (change: GithubChange) => Promise<boolean>;
  onCheckout?: () => void;
  onLoadMore?: () => void;
  loadingMore?: boolean;
  onAsk?: (action: AgentAction) => void;
  /** The pane's own buttons, when this bar is the only one. */
  controls?: ReactNode;
}) {
  const [editing, setEditing] = useState(false);
  const [deletingBranch, setDeletingBranch] = useState(false);
  const open: OpenItem | null = useMemo(
    () => (detail ? { detail, repo, choices, now, busy, change: onChange, ask: onAsk, openUrl: onOpenUrl } : null),
    [detail, repo, choices, now, busy, onChange, onAsk, onOpenUrl],
  );

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className={cn("flex min-h-9 shrink-0 items-center gap-0.5 px-2", onBack && "bg-card-header")}>
        {onBack && (
          <IconButton label="Back to list" onClick={onBack} className="size-7">
            <ArrowLeft aria-hidden className="size-4" />
          </IconButton>
        )}
        <span className="min-w-0 flex-1 truncate px-1.5 text-2sm text-muted-foreground">
          {item.kind === "issues" ? "Issue" : "Pull request"} #{item.number}
        </span>
        {busy && (
          <span role="status" className="px-1 text-muted-foreground">
            <Spinner className="size-3.5" />
            <span className="sr-only">Working</span>
          </span>
        )}
        {onAsk && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="compact" variant="ghost">
                <Bot aria-hidden />
                Ask agent
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-56">
              {agentActions(item).map((entry) => (
                <DropdownMenuItem key={entry.action} onSelect={() => onAsk(entry.action)}>{entry.label}</DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <IconButton label="More actions" className="size-7"><Ellipsis aria-hidden className="size-4" /></IconButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-52">
            <DropdownMenuItem onSelect={() => onOpenUrl(item.url)}>Open on GitHub<ExternalLink aria-hidden className="ml-auto" /></DropdownMenuItem>
            <DropdownMenuItem onSelect={() => copyText(item.url)}>Copy link</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => copyText(item.title)}>Copy title</DropdownMenuItem>
            {detail && (
              <ItemMenu detail={detail} repo={repo} busy={busy} onChange={onChange} onCheckout={onCheckout}
                onEdit={() => setEditing(true)} onDeleteBranch={() => setDeletingBranch(true)} />
            )}
          </DropdownMenuContent>
        </DropdownMenu>
        {controls}
      </div>

      {open === null ? (
        <div className="min-h-0 flex-1 overflow-y-auto">
          {error ? <ListError error={error} /> : null}
          <div className="p-4"><Heading item={item} now={now} /></div>
          {error ? null : <DetailSkeleton />}
        </div>
      ) : (
        <OpenItemProvider value={open}>
          <Body error={error} editing={editing} onEdited={() => setEditing(false)} onLoadMore={onLoadMore} loadingMore={loadingMore} />
          <DeleteBranchDialog open={deletingBranch} onClose={() => setDeletingBranch(false)} />
        </OpenItemProvider>
      )}
    </div>
  );
}

/** What is needed now and then: it lives in the menu so the dock keeps to what is next. */
function ItemMenu({ detail, repo, busy, onChange, onCheckout, onEdit, onDeleteBranch }: {
  detail: GithubDetail;
  repo: GithubRepo;
  busy: boolean;
  onChange: (change: GithubChange) => Promise<boolean>;
  onCheckout?: () => void;
  onEdit: () => void;
  onDeleteBranch: () => void;
}) {
  const { item, pr } = detail;
  const open = item.state === "open";
  return (
    <>
      <DropdownMenuSeparator />
      {detail.canUpdate && <DropdownMenuItem onSelect={onEdit}>Edit title and description</DropdownMenuItem>}
      {pr && onCheckout && <DropdownMenuItem disabled={busy} onSelect={onCheckout}>Check out branch</DropdownMenuItem>}
      {pr && open && pr.canUpdateBranch && (
        <DropdownMenuItem disabled={busy} onSelect={() => void onChange({ type: "updateBranch", head: pr.headOid })}>Update from {item.base}</DropdownMenuItem>
      )}
      {pr && open && (detail.mine || repo.info.canWrite) && (
        <DropdownMenuItem disabled={busy} onSelect={() => void onChange({ type: "draft", id: item.id, on: !item.draft })}>
          {item.draft ? "Ready for review" : "Convert to draft"}
        </DropdownMenuItem>
      )}
      {repo.info.canWrite && (
        <DropdownMenuItem disabled={busy} onSelect={() => void onChange({ type: "lock", on: !detail.locked })}>
          {detail.locked ? "Unlock conversation" : "Lock conversation"}
        </DropdownMenuItem>
      )}
      {canDeleteBranch(detail, repo) && <DropdownMenuItem variant="destructive" disabled={busy} onSelect={onDeleteBranch}>Delete branch</DropdownMenuItem>}
    </>
  );
}

function Body({ error, editing, onEdited, onLoadMore, loadingMore }: {
  error: unknown;
  editing: boolean;
  onEdited: () => void;
  onLoadMore?: () => void;
  loadingMore?: boolean;
}) {
  const { detail, now } = useOpenItem();
  const { item, pr } = detail;
  const [tab, setTab] = useState<Tab>("conversation");
  const [draft, setDraft] = useState("");
  const onQuote = useCallback((body: string) => {
    setDraft((now) => `${now === "" ? "" : `${now.trimEnd()}\n\n`}${quoted(body)}`);
  }, []);
  const tabs: { id: Tab; label: string; count?: number }[] = [
    { id: "conversation", label: "Conversation" },
    { id: "commits", label: "Commits", count: pr?.commits },
    { id: "files", label: "Files", count: pr?.files },
    { id: "checks", label: "Checks", count: pr?.checks.length },
  ];
  return (
    <>
      <div className="scroll-thumb min-h-0 flex-1 overflow-x-hidden overflow-y-auto">
        {error ? <ListError error={error} /> : null}
        <div className="mx-auto flex w-full max-w-[760px] flex-col gap-3 px-4 pt-4">
          {editing ? <EditForm onDone={onEdited} /> : <Heading item={item} now={now} detail={detail} />}
          <div className="-mx-2"><Properties /></div>
        </div>
        {pr && (
          <div className="sticky top-0 z-10 bg-card">
            <div role="group" aria-label="Pull request" className="mx-auto flex w-full max-w-[760px] gap-0.5 overflow-x-auto px-2 py-2 [scrollbar-width:none]">
              {tabs.map(({ id, label, count }) => (
                <PaneTab key={id} active={tab === id} count={count} onClick={() => setTab(id)}>{label}</PaneTab>
              ))}
            </div>
          </div>
        )}
        <div className="mx-auto w-full max-w-[760px] px-4 pt-3 pb-6">
          {pr && tab === "commits" ? <Commits />
            : pr && tab === "files" ? <Files />
            : pr && tab === "checks" ? <Checks />
            : <Conversation onQuote={onQuote} onLoadMore={onLoadMore} loadingMore={loadingMore} />}
        </div>
      </div>
      <Dock draft={draft} onDraft={setDraft} onShowChecks={() => setTab("checks")} />
    </>
  );
}

function Heading({ item, now, detail }: { item: GithubItem; now: number; detail?: GithubDetail }) {
  const pr = detail?.pr ?? null;
  const from = pr?.crossRepo && pr.headRepo.includes("/") ? `${pr.headRepo.split("/")[0]}:${item.head}` : item.head;
  return (
    <div className="flex flex-col gap-2">
      <h2 className="text-lg leading-snug font-semibold tracking-tight text-balance wrap-anywhere text-foreground select-text">{item.title}</h2>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-2sm text-subtle-foreground">
        <StatePill style={stateStyle(item)} />
        <span>{pr?.mergedBy ? `${pr.mergedBy} merged this, opened by ${item.author} ${ago(item.created, now)}` : `${item.author} opened this ${ago(item.created, now)}`}</span>
      </div>
      {item.kind === "pulls" && item.head !== "" && (
        <div className="flex items-center gap-2 text-2sm text-subtle-foreground">
          <span className="min-w-0 truncate font-mono text-2sm" title={`${from} into ${item.base}`}>
            <span className="text-muted-foreground">{from}</span> → {item.base}
          </span>
          {pr && <Delta additions={pr.additions} deletions={pr.deletions} />}
        </div>
      )}
    </div>
  );
}

function EditForm({ onDone }: { onDone: () => void }) {
  const { detail, busy, change } = useOpenItem();
  const [initial, setInitial] = useState({ title: detail.item.title, body: detail.body });
  const [title, setTitle] = useState(detail.item.title);
  const [body, setBody] = useState(detail.body);
  const save = async () => {
    const nextTitle = title.trim();
    if (nextTitle === "" || busy) return;
    if (nextTitle !== initial.title) {
      if (!(await change({ type: "rename", title: nextTitle }))) return;
      setInitial((prev) => ({ ...prev, title: nextTitle }));
    }
    if (body !== initial.body) {
      if (!(await change({ type: "describe", body }))) return;
      setInitial((prev) => ({ ...prev, body }));
    }
    onDone();
  };
  return (
    <form className="flex flex-col gap-2" onSubmit={(event) => { event.preventDefault(); void save(); }}>
      <Input aria-label="Title" autoFocus value={title} onChange={(event) => setTitle(event.target.value)} />
      <Textarea aria-label="Description" value={body} onChange={(event) => setBody(event.target.value)} onKeyDown={sendsOnEnter(() => void save())} className="max-h-[45dvh] min-h-32" />
      <div className="flex justify-end gap-1.5">
        <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onDone}>Cancel</Button>
        <Button type="submit" size="sm" disabled={busy || title.trim() === ""}>Save</Button>
      </div>
    </form>
  );
}

function DetailSkeleton() {
  return (
    <div aria-hidden className="flex animate-pulse flex-col gap-7 px-4 pt-3">
      {[3, 2].map((bars, post) => (
        <div key={post} className="flex flex-col gap-2.5">
          <div className="flex items-center gap-2">
            <div className="size-5 rounded-full bg-muted" />
            <div className="h-2.5 w-[30%] rounded-xs bg-muted" />
          </div>
          {Array.from({ length: bars }, (_, i) => (
            <div key={i} className="h-2 rounded-xs bg-muted" style={{ width: `${[95, 80, 60][i]}%` }} />
          ))}
        </div>
      ))}
    </div>
  );
}
