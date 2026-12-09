import {
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  Ellipsis,
  ExternalLink,
  GitBranch,
  GitCommitHorizontal,
  MessageSquare,
  Pencil,
  RefreshCw,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import { ChatMarkdown } from "@/chat/ChatMarkdown";
import { cn } from "@/lib/utils";
import type { GithubDetail } from "@/protocol/GithubDetail";
import type { GithubEntry } from "@/protocol/GithubEntry";
import type { GithubFile } from "@/protocol/GithubFile";
import type { GithubItem } from "@/protocol/GithubItem";
import type { GithubRepo } from "@/protocol/GithubRepo";
import { Button } from "@/ui/button";
import { Textarea } from "@/ui/textarea";

import {
  ago,
  associationBadge,
  agentActions,
  commitsOf,
  openedLine,
  plural,
  reactionEmoji,
  reviewVerb,
  reviewerStyle,
  stateStyle,
  type AgentAction,
} from "./pane.logic";
import { Avatar, LabelPill, StateGlyph, StatePill, TONE_TEXT } from "./parts";
import { ListError } from "./GithubList";

/**
 * The pane's detail column: the item's header, the metadata card, the Conversation / Commits / Files changed tabs
 * and the comment box. A pull request adds its branches, its size and its reviewers; everything else is the same
 * for an issue.
 */

type Tab = "conversation" | "commits" | "files";

export function GithubDetailColumn({
  item,
  detail,
  repo,
  error,
  fetching,
  now,
  stacked,
  onBack,
  onOpenUrl,
  onComment,
  onAsk,
  onCheckout,
}: {
  /** The header's facts: the loaded detail, or the row that was clicked while it is on its way. */
  item: GithubItem;
  detail: GithubDetail | undefined;
  repo: GithubRepo | null;
  error: unknown;
  fetching: boolean;
  now: number;
  stacked: boolean;
  onBack: () => void;
  onOpenUrl: (url: string) => void;
  onComment: (body: string) => Promise<unknown>;
  onAsk: (action: AgentAction) => void;
  onCheckout: () => void;
}) {
  const [tab, setTab] = useState<Tab>("conversation");
  const style = stateStyle(item);
  const pr = detail?.pr ?? null;

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      {stacked ? (
        <div className="flex shrink-0 px-2.5 pt-2">
          <Button variant="ghost" size="sm" onClick={onBack} className="h-7 gap-1 px-2 text-xs text-muted-foreground">
            <ArrowLeft />
            Back to list
          </Button>
        </div>
      ) : null}

      <div className="flex shrink-0 flex-col gap-2.5 border-b border-border px-4 pt-3.5 pb-3">
        <div className="flex flex-wrap items-baseline gap-2">
          <h2 className="min-w-0 flex-1 text-[18px] font-semibold break-words text-foreground">{item.title}</h2>
          <span className="text-[18px] text-subtle-foreground">#{item.number}</span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <StatePill style={style} />
          <span className="text-[12px] text-muted-foreground">{openedLine(item, now)}</span>
          {pr === null ? null : (
            <>
              <span className="inline-flex h-[22px] max-w-full items-center gap-1 rounded-[6px] border border-border bg-inset px-[7px] font-mono text-[11.5px] text-muted-foreground">
                <GitBranch aria-hidden size={12} className="shrink-0" />
                <span className="truncate">
                  {pr.crossRepo && pr.headRepo.includes("/") ? `${pr.headRepo.split("/")[0]}:` : ""}
                  {item.head} → {item.base}
                </span>
              </span>
              <span className="flex items-center gap-1.5 text-[12px]">
                <span className="text-state-open">+{pr.additions}</span>
                <span className="text-state-closed">−{pr.deletions}</span>
              </span>
            </>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <AskAgent item={item} onAsk={onAsk} />
          <Button variant="outline" size="sm" onClick={() => onOpenUrl(item.url)} className="h-[26px] gap-1.5 border-panel-border px-2.5 text-[12px]">
            <ExternalLink />
            Open on GitHub
          </Button>
          <MoreActions onCheckout={onCheckout} onOpenUrl={() => onOpenUrl(item.url)} />
          {fetching ? (
            <span className="flex items-center gap-1.5 text-muted-foreground">
              <RefreshCw aria-hidden size={12} className="animate-spin" />
              <span className="text-[12px]">Refreshing…</span>
            </span>
          ) : null}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        {error ? (
          <ListError error={error} />
        ) : detail === null || detail === undefined ? (
          <DetailSkeleton />
        ) : (
          <>
            <div className="px-4 py-3">
              <MetaCard detail={detail} repo={repo} />
            </div>
            {pr === null ? null : (
              <div className="flex items-end gap-0.5 border-b border-border px-4">
                <LineTab label="Conversation" active={tab === "conversation"} onClick={() => setTab("conversation")} />
                <LineTab label="Commits" count={pr.commits} active={tab === "commits"} onClick={() => setTab("commits")} />
                <LineTab label="Files changed" count={pr.files} active={tab === "files"} onClick={() => setTab("files")} />
              </div>
            )}
            <div className="flex flex-col gap-3 px-4 py-3">
              {pr !== null && tab === "commits" ? (
                <CommitsTab detail={detail} now={now} />
              ) : pr !== null && tab === "files" ? (
                <FilesTab files={detail.files} detail={detail} repo={repo} />
              ) : (
                <Conversation detail={detail} canTriage={repo?.info.canTriage ?? false} now={now} onComment={onComment} />
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function AskAgent({ item, onAsk }: { item: GithubItem; onAsk: (action: AgentAction) => void }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="relative">
      <Button size="sm" onClick={() => setOpen((current) => !current)} className="h-[26px] gap-1 px-2.5 text-[12px]">
        Ask agent
        <ChevronDown aria-hidden size={12} />
      </Button>
      {open ? (
        <>
          {/* The menu closes on any click outside it, which is the whole pane. */}
          <div className="fixed inset-0 z-40" onClick={() => setOpen(false)} aria-hidden />
          <div className="absolute top-[30px] left-0 z-50 flex w-[240px] flex-col gap-0.5 rounded-[10px] border border-panel-border bg-popover p-1.5 shadow-lg">
            {agentActions(item).map((entry) => (
              <button
                key={entry.action}
                type="button"
                onClick={() => {
                  setOpen(false);
                  onAsk(entry.action);
                }}
                className="rounded-[6px] px-2 py-1.5 text-left text-[12.5px] text-foreground transition-colors hover:bg-secondary-hover"
              >
                {entry.label}
              </button>
            ))}
          </div>
        </>
      ) : null}
    </div>
  );
}

function MoreActions({ onCheckout, onOpenUrl }: { onCheckout: () => void; onOpenUrl: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="relative">
      <Button
        variant="outline"
        size="sm"
        aria-label="More actions"
        onClick={() => setOpen((current) => !current)}
        className="h-[26px] w-[26px] justify-center border-panel-border p-0"
      >
        <Ellipsis />
      </Button>
      {open ? (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setOpen(false)} aria-hidden />
          <div className="absolute top-[30px] left-0 z-50 flex w-[200px] flex-col gap-0.5 rounded-[10px] border border-panel-border bg-popover p-1.5 shadow-lg">
            <MenuAction
              label="Check out locally"
              onClick={() => {
                setOpen(false);
                onCheckout();
              }}
            />
            <MenuAction
              label="Open on GitHub"
              onClick={() => {
                setOpen(false);
                onOpenUrl();
              }}
            />
          </div>
        </>
      ) : null}
    </div>
  );
}

function MenuAction({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="rounded-[6px] px-2 py-1.5 text-left text-[12.5px] text-foreground transition-colors hover:bg-secondary-hover"
    >
      {label}
    </button>
  );
}

function LineTab({ label, count, active, onClick }: { label: string; count?: number; active: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "-mb-px flex h-8 items-center gap-1.5 border-b-2 px-2.5 text-[12.5px] font-medium transition-colors",
        active ? "border-primary text-foreground" : "border-transparent text-muted-foreground hover:text-foreground",
      )}
    >
      {label}
      {count === undefined ? null : (
        <span className="inline-flex h-4 min-w-[18px] items-center justify-center rounded-full bg-accent px-[5px] text-[10.5px] text-muted-foreground">
          {count}
        </span>
      )}
    </button>
  );
}

/** The card every part of a conversation is drawn in. */
function Card({ children, outline }: { children: ReactNode; outline?: string }) {
  return (
    <div
      className="flex flex-col overflow-hidden rounded-[8px] border bg-card"
      style={{ borderColor: outline ?? "var(--border)" }}
    >
      {children}
    </div>
  );
}

function CardHeader({ children }: { children: ReactNode }) {
  return <div className="flex min-h-9 shrink-0 flex-wrap items-center gap-2 border-b border-border bg-card-header px-3 py-1.5">{children}</div>;
}

function MetaCard({ detail, repo }: { detail: GithubDetail; repo: GithubRepo | null }) {
  const pr = detail.pr;
  const reviewers = pr === null ? [] : [...pr.reviews.map((review) => ({ who: review.who, state: review.state })), ...pr.requested.filter((who) => !pr.reviews.some((review) => review.who === who)).map((who) => ({ who, state: "REQUESTED" }))];
  // Editing needs a write path this pane does not have yet; the pencil says so instead of doing nothing.
  const canTriage = repo !== null && repo.info.canTriage;
  return (
    <Card>
      <div className="flex flex-col gap-2 p-3">
        <MetaRow label="LABELS" canTriage={canTriage}>
          {detail.item.labels.length === 0 ? (
            <span className="text-[12px] text-subtle-foreground">None yet</span>
          ) : (
            <span className="flex flex-wrap gap-1.5">
              {detail.item.labels.map((label) => (
                <LabelPill key={label.id || label.name} label={label} />
              ))}
            </span>
          )}
        </MetaRow>
        <MetaRow label="ASSIGNEES" canTriage={canTriage}>
          {detail.item.assignees.length === 0 ? (
            <span className="text-[12px] text-subtle-foreground">No one</span>
          ) : (
            <span className="flex flex-wrap items-center gap-2.5">
              {detail.item.assignees.map((user) => (
                <span key={user.id || user.login} className="flex items-center gap-1.5 text-[12px] text-muted-foreground">
                  <Avatar login={user.login} size={16} />
                  {user.login}
                </span>
              ))}
            </span>
          )}
        </MetaRow>
        <MetaRow label="MILESTONE" canTriage={canTriage}>
          <span className="text-[12px] text-muted-foreground">{detail.item.milestone?.title ?? <span className="text-subtle-foreground">None</span>}</span>
        </MetaRow>
        {detail.item.kind === "pulls" ? (
          <MetaRow label="REVIEWERS" canTriage={canTriage}>
            {reviewers.length === 0 ? (
              <span className="text-[12px] text-subtle-foreground">No reviews yet</span>
            ) : (
              <span className="flex flex-wrap items-center gap-2.5">
                {reviewers.map((reviewer) => {
                  const style = reviewerStyle(reviewer.state);
                  return (
                    <span key={reviewer.who} className="flex items-center gap-1.5 text-[12px] text-muted-foreground">
                      <StateGlyph icon={style.icon} tone={style.tone} size={13} />
                      {reviewer.who}
                    </span>
                  );
                })}
              </span>
            )}
          </MetaRow>
        ) : null}
      </div>
    </Card>
  );
}

function MetaRow({ label, canTriage, children }: { label: string; canTriage: boolean; children: ReactNode }) {
  return (
    <div className="flex min-h-[22px] items-start gap-2.5">
      <span className="w-[84px] shrink-0 pt-0.5 text-[10.5px] font-semibold tracking-[0.08em] text-subtle-foreground uppercase">{label}</span>
      <span className="min-w-0 flex-1 pt-px">{children}</span>
      <button
        type="button"
        disabled
        title={
          canTriage
            ? "Editing this from m4code is not available yet."
            : "Only a triager of this repository can change this."
        }
        className="inline-flex h-[22px] shrink-0 items-center gap-1 rounded-[6px] px-2 text-[11.5px] font-medium text-muted-foreground/60"
      >
        <Pencil aria-hidden size={12} />
        Edit
      </button>
    </div>
  );
}

function Conversation({
  detail,
  canTriage,
  now,
  onComment,
}: {
  detail: GithubDetail;
  /** Only a triager may comment on a locked conversation. */
  canTriage: boolean;
  now: number;
  onComment: (body: string) => Promise<unknown>;
}) {
  return (
    <div className="flex flex-col gap-3">
      <Card>
        <CardHeader>
          <Avatar login={detail.item.author} size={20} />
          <span className="text-[13px] font-semibold text-foreground">{detail.item.author}</span>
          <span className="text-[12px] text-muted-foreground">
            {detail.item.state === "merged" ? "merged" : "opened"} {ago(detail.item.created, now)}
            {detail.edited ? " · edited" : ""}
          </span>
          <AssocBadge assoc={detail.assoc} />
        </CardHeader>
        <div className="flex flex-col gap-2.5 p-3">
          {detail.body.trim() === "" ? (
            <p className="text-xs text-subtle-foreground">No description provided.</p>
          ) : (
            <ChatMarkdown text={detail.body} className="text-[13.5px]" />
          )}
          <Reactions reactions={detail.reactions} />
        </div>
      </Card>

      {detail.timeline.map((entry, index) => (
        <TimelineEntry key={entryKey(entry, index)} entry={entry} now={now} />
      ))}

      {detail.locked && !canTriage ? (
        <div className="flex flex-wrap items-center gap-2 rounded-[6px] border border-border bg-card px-2.5 py-1.5 text-xs text-muted-foreground">
          <span className="font-semibold text-foreground">Conversation locked</span>
          Only collaborators can comment on this conversation.
        </div>
      ) : (
        <CommentBox onComment={onComment} />
      )}
    </div>
  );
}

function entryKey(entry: GithubEntry, index: number): string {
  switch (entry.type) {
    case "comment":
      return `comment-${entry.comment.id}`;
    case "review":
      return `review-${entry.review.author}-${entry.review.created}`;
    case "commit":
      return `commit-${entry.commit.short}`;
    case "event":
      return `event-${entry.event.created}-${index}`;
  }
}

function TimelineEntry({ entry, now }: { entry: GithubEntry; now: number }) {
  switch (entry.type) {
    case "comment": {
      const comment = entry.comment;
      return (
        <Card>
          <CardHeader>
            <Avatar login={comment.author} size={20} />
            <span className="text-[13px] font-semibold text-foreground">{comment.author}</span>
            <span className="text-[12px] text-muted-foreground">
              commented {ago(comment.created, now)}
              {comment.edited ? " · edited" : ""}
            </span>
            <AssocBadge assoc={comment.assoc} />
          </CardHeader>
          <div className="flex flex-col gap-2.5 p-3">
            <ChatMarkdown text={comment.body} className="text-[13.5px]" />
            <Reactions reactions={comment.reactions} />
          </div>
        </Card>
      );
    }
    case "review": {
      const review = entry.review;
      const verdict = reviewVerb(review.state);
      return (
        <Card outline={`color-mix(in srgb, var(--state-${verdict.tone}) 50%, transparent)`}>
          <CardHeader>
            <Avatar login={review.author} size={20} />
            <span className="text-[13px] font-semibold text-foreground">{review.author}</span>
            <span className={cn("flex items-center gap-1 text-[12px]", TONE_TEXT[verdict.tone])}>
              <StateGlyph icon={verdict.icon} tone={verdict.tone} size={13} />
              {verdict.verb}
            </span>
            <span className="ml-auto text-[11.5px] text-subtle-foreground">{ago(review.created, now)}</span>
          </CardHeader>
          {review.body.trim() !== "" ? (
            <div className="p-3">
              <ChatMarkdown text={review.body} className="text-[13.5px]" />
            </div>
          ) : null}
          {review.comments.map((comment, index) => (
            <div key={`${comment.path}-${index}`} className="flex flex-col border-t border-border">
              <div className="flex flex-wrap items-center gap-2 px-3 py-1.5">
                <span className="font-mono text-[11.5px] text-muted-foreground">
                  {comment.path}
                  {comment.line === null ? "" : `:${comment.line}`}
                </span>
                {comment.outdated ? (
                  <span className="rounded-full border border-panel-border px-1.5 py-px text-[10.5px] text-muted-foreground">Outdated</span>
                ) : null}
              </div>
              <Hunk hunk={comment.hunk} />
              <div className="p-3">
                <ChatMarkdown text={`**${comment.author}**: ${comment.body}`} className="text-[13.5px]" />
              </div>
            </div>
          ))}
        </Card>
      );
    }
    case "event": {
      const event = entry.event;
      return (
        <div className="flex flex-wrap items-center gap-1.5 px-1 text-[12px]">
          <span aria-hidden className="text-subtle-foreground">
            •
          </span>
          <span className="font-medium text-muted-foreground">{event.actor}</span>
          <span className="text-muted-foreground">{event.what}</span>
          {event.label === null ? null : <LabelPill label={event.label} />}
          <span className="text-subtle-foreground">{ago(event.created, now)}</span>
        </div>
      );
    }
    case "commit": {
      const commit = entry.commit;
      return (
        <div className="flex items-center gap-2 px-1">
          <GitCommitHorizontal aria-hidden size={14} className="shrink-0 text-subtle-foreground" />
          <span className="shrink-0 font-mono text-[11.5px] text-primary">{commit.short}</span>
          <span className="min-w-0 flex-1 truncate text-[13px] text-foreground">{commit.headline}</span>
          <span className="shrink-0 text-[11.5px] text-subtle-foreground">
            {commit.author} · {ago(commit.created, now)}
          </span>
        </div>
      );
    }
  }
}

function AssocBadge({ assoc }: { assoc: string }) {
  const badge = associationBadge(assoc);
  if (badge === null) return null;
  return (
    <span className="rounded-full border border-panel-border px-[7px] py-px text-[11px] font-medium text-muted-foreground">{badge}</span>
  );
}

function Reactions({ reactions }: { reactions: { content: string; count: number; mine: boolean }[] }) {
  const shown = reactions.filter((reaction) => reaction.count > 0);
  if (shown.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {shown.map((reaction) => (
        <span
          key={reaction.content}
          title={`${reaction.count} ${reaction.content.toLowerCase().replaceAll("_", " ")}`}
          className={cn(
            "inline-flex h-[22px] items-center gap-1 rounded-[11px] border px-2 text-xs",
            reaction.mine ? "border-primary text-foreground" : "border-border bg-card-header text-muted-foreground",
          )}
        >
          <span aria-hidden>{reactionEmoji(reaction.content)}</span>
          {reaction.count}
        </span>
      ))}
    </div>
  );
}

/** The last lines of a review's hunk, with the added and removed ones banded. */
function Hunk({ hunk }: { hunk: string }) {
  const lines = hunk.split("\n").slice(-6).filter((line) => line !== "");
  if (lines.length === 0) return null;
  return (
    <div className="overflow-hidden border-y border-border bg-inset py-1 font-mono text-[11.5px]">
      {lines.map((line, index) => (
        <div
          key={index}
          className={cn(
            "px-2.5 whitespace-nowrap",
            line.startsWith("+") ? "bg-diff-added" : line.startsWith("-") ? "bg-diff-removed" : "",
          )}
        >
          {line}
        </div>
      ))}
    </div>
  );
}

function CommentBox({ onComment }: { onComment: (body: string) => Promise<unknown> }) {
  const [body, setBody] = useState("");
  const [sending, setSending] = useState(false);

  const submit = async () => {
    const text = body.trim();
    if (text === "" || sending) return;
    setSending(true);
    try {
      await onComment(text);
      setBody("");
    } finally {
      setSending(false);
    }
  };

  return (
    <Card>
      <CardHeader>
        <MessageSquare aria-hidden size={13} className="text-muted-foreground" />
        <span className="text-[13px] font-medium text-foreground">Add a comment</span>
      </CardHeader>
      <div className="p-3">
        <Textarea
          aria-label="Add a comment"
          placeholder="Leave a comment (Markdown)"
          value={body}
          onChange={(event) => setBody(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
              event.preventDefault();
              void submit();
            }
          }}
          className="min-h-16 text-[13.5px]"
        />
      </div>
      <div className="flex flex-wrap items-center justify-end gap-1.5 border-t border-border px-3 py-2.5">
        <Button size="sm" onClick={() => void submit()} disabled={body.trim() === "" || sending} className="h-[26px] px-2.5 text-xs">
          {sending ? "Commenting…" : "Comment"}
        </Button>
      </div>
    </Card>
  );
}

function CommitsTab({ detail, now }: { detail: GithubDetail; now: number }) {
  const commits = commitsOf(detail.timeline);
  if (commits.length === 0) return <p className="text-xs text-subtle-foreground">No commits loaded.</p>;
  return (
    <div className="flex flex-col gap-2">
      {commits.map((commit, index) => (
        <div key={`${commit.short}-${index}`} className="flex items-center gap-2">
          <GitCommitHorizontal aria-hidden size={14} className="shrink-0 text-subtle-foreground" />
          <span className="shrink-0 font-mono text-[11.5px] text-primary">{commit.short}</span>
          <span className="min-w-0 flex-1 truncate text-[13px] text-foreground">{commit.headline}</span>
          <span className="shrink-0 text-[11.5px] text-subtle-foreground">
            {commit.author} · {ago(commit.created, now)}
          </span>
        </div>
      ))}
      {detail.next === null ? null : (
        <p className="text-xs text-subtle-foreground">More activity exists: open Conversation and load more to see later commits.</p>
      )}
    </div>
  );
}

const MAX_DIFF_LINES = 400;

function FilesTab({ files, detail, repo }: { files: GithubFile[]; detail: GithubDetail; repo: GithubRepo | null }) {
  const [expanded, setExpanded] = useState<string | null>(null);
  if (files.length === 0) {
    return (
      <p className="text-xs text-subtle-foreground">
        {detail.pr?.files === 0 || detail.pr === null ? "No files changed." : "GitHub did not hand over the changed files."}
      </p>
    );
  }
  const additions = files.reduce((total, file) => total + file.additions, 0);
  const deletions = files.reduce((total, file) => total + file.deletions, 0);
  return (
    <div className="flex flex-col gap-2.5">
      <p className="text-[12px] text-muted-foreground">
        {plural(files.length, "file")} · <span className="text-state-open">+{additions}</span>{" "}
        <span className="text-state-closed">−{deletions}</span>
      </p>
      {files.map((file) => (
        <FileCard
          key={file.path}
          file={file}
          open={expanded === file.path}
          onToggle={() => setExpanded((current) => (current === file.path ? null : file.path))}
          url={fileUrl(repo, detail.item.number)}
        />
      ))}
    </div>
  );
}

function fileUrl(repo: GithubRepo | null, number: number): string | null {
  if (repo === null || repo.repo.url === "") return null;
  return `${repo.repo.url}/pull/${number}/files`;
}

function FileCard({ file, open, onToggle, url }: { file: GithubFile; open: boolean; onToggle: () => void; url: string | null }) {
  const [all, setAll] = useState(false);
  const shown = all ? file.lines : file.lines.slice(0, MAX_DIFF_LINES);
  const hidden = file.lines.length - shown.length;
  return (
    <Card>
      <button
        type="button"
        onClick={onToggle}
        className="flex h-8 w-full items-center gap-2 border-b border-border bg-card-header px-3 text-left transition-colors hover:bg-row-hover"
      >
        {open ? (
          <ChevronDown aria-hidden size={12} className="shrink-0 text-subtle-foreground" />
        ) : (
          <ChevronRight aria-hidden size={12} className="shrink-0 text-subtle-foreground" />
        )}
        <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-foreground">{file.path}</span>
        {file.status === "modified" || file.status === "" ? null : (
          <span className="rounded-full border border-panel-border px-1.5 py-px text-[10.5px] text-muted-foreground">{file.status}</span>
        )}
        <span className="text-[11.5px] text-state-open">+{file.additions}</span>
        <span className="text-[11.5px] text-state-closed">−{file.deletions}</span>
      </button>
      {open ? (
        file.noPatch ? (
          <p className="p-3 text-xs text-subtle-foreground">
            No inline diff for this file (binary or too large).{" "}
            {url === null ? null : (
              <a href={url} target="_blank" rel="noreferrer" className="text-primary underline-offset-2 hover:underline">
                Open on GitHub
              </a>
            )}
            .
          </p>
        ) : (
          <div className="overflow-x-auto py-1 font-mono text-[11.5px]">
            {shown.map((line, index) => (
              <div
                key={index}
                className={cn(
                  "flex whitespace-nowrap",
                  line.kind === "add" ? "bg-diff-added" : line.kind === "del" ? "bg-diff-removed" : line.kind === "hunk" ? "text-muted-foreground" : "",
                )}
                style={line.kind === "hunk" ? { backgroundColor: "color-mix(in srgb, var(--info) 8%, transparent)" } : undefined}
              >
                <span className="w-10 shrink-0 pr-1.5 text-right text-subtle-foreground">{line.old ?? ""}</span>
                <span className="w-10 shrink-0 pr-1.5 text-right text-subtle-foreground">{line.new ?? ""}</span>
                <span className="w-3 shrink-0 text-muted-foreground">{line.kind === "add" ? "+" : line.kind === "del" ? "-" : " "}</span>
                <span>{line.text === "" ? " " : line.text}</span>
              </div>
            ))}
            {hidden > 0 ? (
              <div className="p-2">
                <Button variant="ghost" size="xs" onClick={() => setAll(true)} className="gap-1 text-muted-foreground">
                  <ChevronDown />
                  Show {hidden} more lines
                </Button>
              </div>
            ) : null}
          </div>
        )
      ) : null}
    </Card>
  );
}

/** The shape of a detail that has not arrived: a header, a body and two comments. */
function DetailSkeleton() {
  return (
    <div aria-hidden className="flex animate-pulse flex-col gap-3 p-4">
      {[4, 2, 3].map((bars, card) => (
        <div key={card} className="flex flex-col gap-2 rounded-[8px] border border-border bg-card p-3">
          <div className="flex items-center gap-2">
            <div className="size-5 rounded-full bg-muted" />
            <div className="h-2.5 w-[30%] rounded-[4px] bg-muted" />
          </div>
          {Array.from({ length: bars }, (_, index) => (
            <div key={index} className="h-2 rounded-[4px] bg-muted" style={{ width: `${[95, 80, 88, 50][index % 4]}%` }} />
          ))}
        </div>
      ))}
    </div>
  );
}
