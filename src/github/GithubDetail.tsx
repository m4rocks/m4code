import {
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  Ellipsis,
  ExternalLink,
  GitBranch,
  GitCommitHorizontal,
  MessageSquare,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import { copyText } from "@/chat/actions";
import { ChatMarkdown } from "@/chat/markdown/ChatMarkdown";
import { cn } from "@/lib/utils";
import type { GithubDetail } from "@/protocol/GithubDetail";
import type { GithubEntry } from "@/protocol/GithubEntry";
import type { GithubFile } from "@/protocol/GithubFile";
import type { GithubItem } from "@/protocol/GithubItem";
import type { GithubRepo } from "@/protocol/GithubRepo";
import { Button } from "@/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/ui/dropdown-menu";
import { Spinner } from "@/ui/spinner";
import { Textarea } from "@/ui/textarea";

import { ListError } from "./GithubList";
import {
  agentActions,
  ago,
  associationBadge,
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

type Tab = "conversation" | "commits" | "files";
const MAX_DIFF_LINES = 400;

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
  onAction,
  pending,
}: {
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
  onAction: (operation: "checkout" | "close" | "reopen") => void;
  pending: "checkout" | "close" | "reopen" | null;
}) {
  const [tab, setTab] = useState<Tab>("conversation");
  const pr = detail?.pr ?? null;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 flex-col gap-2 border-b border-border px-3 py-2.5">
        <div className="flex items-start gap-1.5">
          {stacked && (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label="Back to list"
              title="Back to list"
              onClick={onBack}
              className="mt-0.5 size-6 shrink-0 rounded-[5px] text-muted-foreground hover:text-foreground"
            >
              <ArrowLeft size={14} />
            </Button>
          )}
          <h2 className="min-w-0 flex-1 text-[16.5px] leading-snug font-semibold break-words text-foreground">
            {item.title} <span className="font-normal text-subtle-foreground">#{item.number}</span>
          </h2>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <StatePill style={stateStyle(item)} />
          <span className="text-[13px] text-muted-foreground">{openedLine(item, now)}</span>
          {pr && (
            <>
              <span className="inline-flex h-[22px] max-w-full items-center gap-1 rounded-[6px] border border-border bg-inset px-[7px] font-mono text-[12.5px] text-muted-foreground">
                <GitBranch aria-hidden size={12} className="shrink-0" />
                <span className="truncate">
                  {pr.crossRepo && pr.headRepo.includes("/") ? `${pr.headRepo.split("/")[0]}:` : ""}
                  {item.head} → {item.base}
                </span>
              </span>
              <span className="flex items-center gap-1.5 text-[13px]">
                <span className="text-state-open">+{pr.additions}</span>
                <span className="text-state-closed">−{pr.deletions}</span>
              </span>
            </>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="sm" className="h-6 gap-1 px-2 text-[12.5px]">
                Ask agent
                <ChevronDown aria-hidden size={12} />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-[240px]">
              {agentActions(item).map((entry) => (
                <DropdownMenuItem key={entry.action} className="text-[13.5px]" onSelect={() => onAsk(entry.action)}>
                  {entry.label}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>

          <Button
            variant="outline"
            size="sm"
            onClick={() => onOpenUrl(item.url)}
            className="h-6 gap-1.5 border-panel-border px-2 text-[12.5px]"
          >
            <ExternalLink />
            Open on GitHub
          </Button>

          {item.kind === "pulls" && (
            <Button size="sm" variant="outline" className="h-6 px-2 text-[12.5px]" disabled={pending !== null}
              onClick={() => onAction("checkout")}>
              {pending === "checkout" ? "Checking out..." : "Check out"}
            </Button>
          )}
          {item.state !== "merged" && (repo?.info.canTriage || detail?.mine) && (
            <Button size="sm" variant="outline" className="h-6 px-2 text-[12.5px]" disabled={pending !== null || !detail}
              onClick={() => onAction(item.state === "open" ? "close" : "reopen")}>
              {pending === "close" ? "Closing..." : pending === "reopen" ? "Reopening..." : item.state === "open" ? "Close" : "Reopen"}
            </Button>
          )}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" size="sm" aria-label="More actions" className="size-6 justify-center border-panel-border p-0">
                <Ellipsis />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-[200px]">
              <DropdownMenuItem className="text-[13.5px]" onSelect={() => copyText(item.url)}>Copy link</DropdownMenuItem>
              <DropdownMenuItem className="text-[13.5px]" onSelect={() => copyText(item.title)}>Copy title</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>

          {fetching && (
            <span className="flex items-center gap-1.5 text-muted-foreground">
              <Spinner className="size-[13px]" />
              <span className="text-[12.5px]">Refreshing…</span>
            </span>
          )}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        {error ? <ListError error={error} /> : null}
        {!detail ? (
          error ? null : <DetailSkeleton />
        ) : (
          <>
            <MetaCard detail={detail} />
            {pr && (
              <div className="flex items-end gap-0.5 border-b border-border px-3">
                <LineTab label="Conversation" active={tab === "conversation"} onClick={() => setTab("conversation")} />
                <LineTab label="Commits" count={pr.commits} active={tab === "commits"} onClick={() => setTab("commits")} />
                <LineTab label="Files changed" count={pr.files} active={tab === "files"} onClick={() => setTab("files")} />
              </div>
            )}
            <div className="flex flex-col gap-2.5 px-3 py-2.5">
              {pr && tab === "commits" ? (
                <CommitsTab detail={detail} now={now} />
              ) : pr && tab === "files" ? (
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

function LineTab({ label, count, active, onClick }: { label: string; count?: number; active: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "-mb-px flex h-8 items-center gap-1.5 border-b-2 px-2.5 text-[13.5px] font-medium transition-colors",
        active ? "border-primary text-foreground" : "border-transparent text-muted-foreground hover:text-foreground",
      )}
    >
      {label}
      {count !== undefined && (
        <span className="inline-flex h-4 min-w-[18px] items-center justify-center rounded-full bg-accent px-[5px] text-[11.5px] text-muted-foreground">
          {count}
        </span>
      )}
    </button>
  );
}

function Card({ children, outline }: { children: ReactNode; outline?: string }) {
  return (
    <div className="flex flex-col overflow-hidden rounded-[8px] border bg-card" style={{ borderColor: outline ?? "var(--border)" }}>
      {children}
    </div>
  );
}

function CardHeader({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-9 shrink-0 flex-wrap items-center gap-2 border-b border-border bg-card-header px-3 py-1.5">
      {children}
    </div>
  );
}

function MetaCard({ detail }: { detail: GithubDetail }) {
  const { pr, item } = detail;
  const reviewers = pr
    ? [
        ...pr.reviews.map((r) => ({ who: r.who, state: r.state })),
        ...pr.requested.filter((who) => !pr.reviews.some((r) => r.who === who)).map((who) => ({ who, state: "REQUESTED" })),
      ]
    : [];
  if (!item.labels.length && !item.assignees.length && !item.milestone && !reviewers.length) return null;

  return (
    <div className="px-3 pt-2.5">
      <Card>
        <div className="flex flex-col gap-1.5 px-3 py-2">
          {item.labels.length > 0 && (
            <MetaRow label="LABELS">
              <span className="flex flex-wrap gap-1.5">
                {item.labels.map((label) => (
                  <LabelPill key={label.id || label.name} label={label} />
                ))}
              </span>
            </MetaRow>
          )}
          {item.assignees.length > 0 && (
            <MetaRow label="ASSIGNEES">
              <span className="flex flex-wrap items-center gap-2">
                {item.assignees.map((user) => (
                  <span key={user.id || user.login} className="flex items-center gap-1.5 text-[13px] text-muted-foreground">
                    <Avatar login={user.login} size={16} />
                    {user.login}
                  </span>
                ))}
              </span>
            </MetaRow>
          )}
          {item.milestone && (
            <MetaRow label="MILESTONE">
              <span className="text-[13px] text-muted-foreground">{item.milestone.title}</span>
            </MetaRow>
          )}
          {reviewers.length > 0 && (
            <MetaRow label="REVIEWERS">
              <span className="flex flex-wrap items-center gap-2">
                {reviewers.map((reviewer) => {
                  const style = reviewerStyle(reviewer.state);
                  return (
                    <span key={reviewer.who} className="flex items-center gap-1.5 text-[13px] text-muted-foreground">
                      <StateGlyph icon={style.icon} tone={style.tone} size={13} />
                      {reviewer.who}
                    </span>
                  );
                })}
              </span>
            </MetaRow>
          )}
        </div>
      </Card>
    </div>
  );
}

function MetaRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-h-[20px] items-start gap-2.5">
      <span className="w-[78px] shrink-0 pt-0.5 text-[11.5px] font-semibold tracking-[0.08em] text-subtle-foreground uppercase">
        {label}
      </span>
      <span className="min-w-0 flex-1 pt-px">{children}</span>
    </div>
  );
}

function CommentCard({
  author,
  meta,
  assoc,
  body,
  emptyText,
  reactions,
}: {
  author: string;
  meta: string;
  assoc: string;
  body: string;
  emptyText?: string;
  reactions: { content: string; count: number; mine: boolean }[];
}) {
  const badge = associationBadge(assoc);
  const shownReactions = reactions.filter((r) => r.count > 0);
  return (
    <Card>
      <CardHeader>
        <Avatar login={author} size={20} />
        <span className="text-[14px] font-semibold text-foreground">{author}</span>
        <span className="text-[13px] text-muted-foreground">{meta}</span>
        {badge && (
          <span className="rounded-full border border-panel-border px-[7px] py-px text-[12px] font-medium text-muted-foreground">
            {badge}
          </span>
        )}
      </CardHeader>
      <div className="flex flex-col gap-2.5 p-3">
        {body.trim() === "" && emptyText ? (
          <p className="text-xs text-subtle-foreground">{emptyText}</p>
        ) : (
          <ChatMarkdown text={body} className="text-[14.5px]" />
        )}
        {shownReactions.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5">
            {shownReactions.map((r) => (
              <span
                key={r.content}
                title={`${r.count} ${r.content.toLowerCase().replaceAll("_", " ")}`}
                className={cn(
                  "inline-flex h-[22px] items-center gap-1 rounded-[11px] border px-2 text-xs",
                  r.mine ? "border-primary text-foreground" : "border-border bg-card-header text-muted-foreground",
                )}
              >
                <span aria-hidden>{reactionEmoji(r.content)}</span>
                {r.count}
              </span>
            ))}
          </div>
        )}
      </div>
    </Card>
  );
}

function CommitRow({
  commit,
  now,
  padded,
}: {
  commit: { short: string; headline: string; author: string; created: number };
  now: number;
  padded?: boolean;
}) {
  return (
    <div className={cn("flex items-center gap-2", padded && "px-1")}>
      <GitCommitHorizontal aria-hidden size={14} className="shrink-0 text-subtle-foreground" />
      <span className="shrink-0 font-mono text-[12.5px] text-primary">{commit.short}</span>
      <span className="min-w-0 flex-1 truncate text-[14px] text-foreground">{commit.headline}</span>
      <span className="shrink-0 text-[12.5px] text-subtle-foreground">
        {commit.author} · {ago(commit.created, now)}
      </span>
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
  canTriage: boolean;
  now: number;
  onComment: (body: string) => Promise<unknown>;
}) {
  return (
    <div className="flex flex-col gap-3">
      <CommentCard
        author={detail.item.author}
        meta={`${detail.item.state === "merged" ? "merged" : "opened"} ${ago(detail.item.created, now)}${detail.edited ? " · edited" : ""}`}
        assoc={detail.assoc}
        body={detail.body}
        emptyText="No description provided."
        reactions={detail.reactions}
      />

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
      const { comment } = entry;
      return (
        <CommentCard
          author={comment.author}
          meta={`commented ${ago(comment.created, now)}${comment.edited ? " · edited" : ""}`}
          assoc={comment.assoc}
          body={comment.body}
          reactions={comment.reactions}
        />
      );
    }
    case "review": {
      const { review } = entry;
      const verdict = reviewVerb(review.state);
      return (
        <Card outline={`color-mix(in srgb, var(--state-${verdict.tone}) 50%, transparent)`}>
          <CardHeader>
            <Avatar login={review.author} size={20} />
            <span className="text-[14px] font-semibold text-foreground">{review.author}</span>
            <span className={cn("flex items-center gap-1 text-[13px]", TONE_TEXT[verdict.tone])}>
              <StateGlyph icon={verdict.icon} tone={verdict.tone} size={13} />
              {verdict.verb}
            </span>
            <span className="ml-auto text-[12.5px] text-subtle-foreground">{ago(review.created, now)}</span>
          </CardHeader>
          {review.body.trim() !== "" && (
            <div className="p-3">
              <ChatMarkdown text={review.body} className="text-[14.5px]" />
            </div>
          )}
          {review.comments.map((comment, i) => (
            <div key={`${comment.path}-${i}`} className="flex flex-col border-t border-border">
              <div className="flex flex-wrap items-center gap-2 px-3 py-1.5">
                <span className="font-mono text-[12.5px] text-muted-foreground">
                  {comment.path}
                  {comment.line === null ? "" : `:${comment.line}`}
                </span>
                {comment.outdated && (
                  <span className="rounded-full border border-panel-border px-1.5 py-px text-[11.5px] text-muted-foreground">
                    Outdated
                  </span>
                )}
              </div>
              <Hunk hunk={comment.hunk} />
              <div className="p-3">
                <ChatMarkdown text={`**${comment.author}**: ${comment.body}`} className="text-[14.5px]" />
              </div>
            </div>
          ))}
        </Card>
      );
    }
    case "event": {
      const { event } = entry;
      return (
        <div className="flex flex-wrap items-center gap-1.5 px-1 text-[13px]">
          <span aria-hidden className="text-subtle-foreground">•</span>
          <span className="font-medium text-muted-foreground">{event.actor}</span>
          <span className="text-muted-foreground">{event.what}</span>
          {event.label && <LabelPill label={event.label} />}
          <span className="text-subtle-foreground">{ago(event.created, now)}</span>
        </div>
      );
    }
    case "commit":
      return <CommitRow commit={entry.commit} now={now} padded />;
  }
}

function Hunk({ hunk }: { hunk: string }) {
  const lines = hunk.split("\n").slice(-6).filter(Boolean);
  if (lines.length === 0) return null;
  return (
    <div className="overflow-hidden border-y border-border bg-inset py-1 font-mono text-[12.5px]">
      {lines.map((line, i) => (
        <div
          key={i}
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
    if (!text || sending) return;
    setSending(true);
    try {
      await onComment(text);
      setBody((current) => current === body ? "" : current);
    } catch {
      // The pane reports the error. Keep the draft for retry.
    } finally {
      setSending(false);
    }
  };

  return (
    <Card>
      <CardHeader>
        <MessageSquare aria-hidden size={13} className="text-muted-foreground" />
        <span className="text-[14px] font-medium text-foreground">Add a comment</span>
      </CardHeader>
      <div className="p-3">
        <Textarea
          aria-label="Add a comment"
          placeholder="Leave a comment (Markdown)"
          value={body}
          onChange={(e) => setBody(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              void submit();
            }
          }}
          className="min-h-16 text-[14.5px]"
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
      {commits.map((commit, i) => (
        <CommitRow key={`${commit.short}-${i}`} commit={commit} now={now} />
      ))}
      {detail.next !== null && (
        <p className="text-xs text-subtle-foreground">More activity exists: open Conversation and load more to see later commits.</p>
      )}
    </div>
  );
}

function FilesTab({ files, detail, repo }: { files: GithubFile[]; detail: GithubDetail; repo: GithubRepo | null }) {
  const [expanded, setExpanded] = useState<string | null>(null);
  if (files.length === 0) {
    return (
      <p className="text-xs text-subtle-foreground">
        {detail.pr?.files === 0 || detail.pr === null ? "No files changed." : "GitHub did not hand over the changed files."}
      </p>
    );
  }
  const additions = files.reduce((sum, f) => sum + f.additions, 0);
  const deletions = files.reduce((sum, f) => sum + f.deletions, 0);
  const url = repo && repo.repo.url !== "" ? `${repo.repo.url}/pull/${detail.item.number}/files` : null;
  return (
    <div className="flex flex-col gap-2.5">
      <p className="text-[13px] text-muted-foreground">
        {plural(files.length, "file")} · <span className="text-state-open">+{additions}</span>{" "}
        <span className="text-state-closed">−{deletions}</span>
      </p>
      {files.map((file) => (
        <FileCard
          key={file.path}
          file={file}
          open={expanded === file.path}
          onToggle={() => setExpanded((cur) => (cur === file.path ? null : file.path))}
          url={url}
        />
      ))}
    </div>
  );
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
        <span className="min-w-0 flex-1 truncate font-mono text-[13px] text-foreground">{file.path}</span>
        {file.status && file.status !== "modified" && (
          <span className="rounded-full border border-panel-border px-1.5 py-px text-[11.5px] text-muted-foreground">{file.status}</span>
        )}
        <span className="text-[12.5px] text-state-open">+{file.additions}</span>
        <span className="text-[12.5px] text-state-closed">−{file.deletions}</span>
      </button>
      {open &&
        (file.noPatch ? (
          <p className="p-3 text-xs text-subtle-foreground">
            No inline diff for this file (binary or too large).{" "}
            {url && (
              <a href={url} target="_blank" rel="noreferrer" className="text-primary underline-offset-2 hover:underline">
                Open on GitHub
              </a>
            )}
            .
          </p>
        ) : (
          <div className="overflow-x-auto py-1 font-mono text-[12.5px]">
            {shown.map((line, i) => (
              <div
                key={i}
                className={cn(
                  "flex whitespace-nowrap",
                  line.kind === "add" ? "bg-diff-added" : line.kind === "del" ? "bg-diff-removed" : line.kind === "hunk" ? "text-muted-foreground" : "",
                )}
                style={line.kind === "hunk" ? { backgroundColor: "color-mix(in srgb, var(--info) 8%, transparent)" } : undefined}
              >
                <span className="w-10 shrink-0 pr-1.5 text-right text-subtle-foreground">{line.old ?? ""}</span>
                <span className="w-10 shrink-0 pr-1.5 text-right text-subtle-foreground">{line.new ?? ""}</span>
                <span className="w-3 shrink-0 text-muted-foreground">{line.kind === "add" ? "+" : line.kind === "del" ? "-" : " "}</span>
                <span>{line.text || " "}</span>
              </div>
            ))}
            {hidden > 0 && (
              <div className="p-2">
                <Button variant="ghost" size="xs" onClick={() => setAll(true)} className="gap-1 text-muted-foreground">
                  <ChevronDown />
                  Show {hidden} more lines
                </Button>
              </div>
            )}
          </div>
        ))}
    </Card>
  );
}

function DetailSkeleton() {
  return (
    <div aria-hidden className="flex animate-pulse flex-col gap-3 p-4">
      {[4, 2, 3].map((bars, card) => (
        <div key={card} className="flex flex-col gap-2 rounded-[8px] border border-border bg-card p-3">
          <div className="flex items-center gap-2">
            <div className="size-5 rounded-full bg-muted" />
            <div className="h-2.5 w-[30%] rounded-[4px] bg-muted" />
          </div>
          {Array.from({ length: bars }, (_, i) => (
            <div key={i} className="h-2 rounded-[4px] bg-muted" style={{ width: `${[95, 80, 88, 50][i % 4]}%` }} />
          ))}
        </div>
      ))}
    </div>
  );
}
