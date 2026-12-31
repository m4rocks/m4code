import { ChevronDown, ChevronRight, Ellipsis, GitCommitHorizontal, SmilePlus } from "lucide-react";
import { memo, useMemo, useState, type ReactNode } from "react";

import { copyText } from "@/chat/actions";
import { ChatMarkdown } from "@/chat/markdown/ChatMarkdown";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { cn } from "@/lib/utils";
import type { GithubComment } from "@/protocol/GithubComment";
import type { GithubCommit } from "@/protocol/GithubCommit";
import type { GithubReaction } from "@/protocol/GithubReaction";
import type { GithubReview } from "@/protocol/GithubReview";
import type { GithubReviewComment } from "@/protocol/GithubReviewComment";
import { Button, IconButton } from "@/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/ui/dropdown-menu";
import { Popover, PopoverContent, PopoverTrigger } from "@/ui/popover";

import { ago, associationBadge, plural, reactionEmoji, REACTIONS, reviewStyle } from "../pane.logic";
import { Avatar, LabelDot, StateGlyph, Tag, TONE_TEXT } from "../parts";
import { useOpenItem } from "./actions";
import { conversationRows, mayWrite, type ConversationRow, type ReviewThread } from "./detail.logic";
import { WriteBox } from "./WriteBox";

/** How many events in a row are shown before they fold into one line. */
const QUIET_SHOWN = 3;
const PROSE = "text-base";

export const Conversation = memo(function Conversation({ onQuote, onLoadMore, loadingMore }: {
  /** Puts a quote of this text in the comment box. */
  onQuote: (body: string) => void;
  onLoadMore?: () => void;
  loadingMore?: boolean;
}) {
  const { detail, now } = useOpenItem();
  const { item } = detail;
  const rows = useMemo(() => conversationRows(detail.timeline), [detail.timeline]);
  return (
    <div className="flex flex-col gap-6">
      <Post author={item.author} assoc={detail.assoc} when={`${ago(item.created, now)}${detail.edited ? ", edited" : ""}`}
        menu={<PostMenu body={detail.body} onQuote={onQuote} />}>
        {detail.body.trim() === "" ? (
          <p className="text-2sm text-subtle-foreground">No description.</p>
        ) : (
          <ChatMarkdown text={detail.body} className={PROSE} />
        )}
        <Reactions subject={item.id} reactions={detail.reactions} />
      </Post>

      {rows.map((row, index) => (
        <Row key={rowKey(row, index)} row={row} onQuote={onQuote} />
      ))}

      {onLoadMore ? (
        <Button size="sm" variant="ghost" className="self-center" disabled={loadingMore} onClick={onLoadMore}>
          {loadingMore ? "Loading…" : "Load more"}
        </Button>
      ) : null}
    </div>
  );
});

function rowKey(row: ConversationRow, index: number): string {
  if (row.type === "comment") return `comment-${row.comment.id}`;
  if (row.type === "review") return `review-${row.review.author}-${row.review.created}-${index}`;
  return `quiet-${index}`;
}

const Row = memo(function Row({ row, onQuote }: { row: ConversationRow; onQuote: (body: string) => void }) {
  switch (row.type) {
    case "comment":
      return <Comment comment={row.comment} onQuote={onQuote} />;
    case "review":
      return <Review review={row.review} threads={row.threads} onQuote={onQuote} />;
    case "quiet":
      return <Quiet entries={row.entries} />;
  }
});

/** Something a person wrote: who and when, then the words, with no box around them. */
function Post({ author, assoc, said, when, menu, children }: {
  author: string;
  assoc?: string;
  said?: ReactNode;
  when: string;
  menu?: ReactNode;
  children?: ReactNode;
}) {
  const badge = assoc === undefined ? null : associationBadge(assoc);
  return (
    <article className="flex min-w-0 flex-col gap-2">
      <header className="flex min-h-6 items-center gap-2">
        <Avatar login={author} size={20} />
        <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1.5 text-2sm text-subtle-foreground">
          <span className="font-medium text-foreground">{author}</span>
          {said}
          <span>{when}</span>
          {badge && <Tag>{badge}</Tag>}
        </span>
        {menu}
      </header>
      {children}
    </article>
  );
}

function PostMenu({ body, onQuote, onEdit, onDelete }: {
  body: string;
  onQuote: (body: string) => void;
  onEdit?: () => void;
  onDelete?: () => void;
}) {
  const { detail, repo } = useOpenItem();
  if (body.trim() === "") return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <IconButton label="Comment actions"><Ellipsis aria-hidden className="size-4" /></IconButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-40">
        {mayWrite(detail, repo) && <DropdownMenuItem onSelect={() => onQuote(body)}>Quote reply</DropdownMenuItem>}
        <DropdownMenuItem onSelect={() => copyText(body)}>Copy text</DropdownMenuItem>
        {onEdit && <DropdownMenuItem onSelect={onEdit}>Edit</DropdownMenuItem>}
        {onDelete && <DropdownMenuItem variant="destructive" onSelect={onDelete}>Delete</DropdownMenuItem>}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function Comment({ comment, onQuote }: { comment: GithubComment; onQuote: (body: string) => void }) {
  const { now, change } = useOpenItem();
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  return (
    <Post author={comment.author} assoc={comment.assoc} when={`${ago(comment.created, now)}${comment.edited ? ", edited" : ""}`}
      menu={
        <PostMenu
          body={comment.body}
          onQuote={onQuote}
          onEdit={comment.canEdit ? () => setEditing(true) : undefined}
          onDelete={comment.canDelete ? () => setDeleting(true) : undefined}
        />
      }>
      {editing ? (
        <WriteBox label="Edit comment" initial={comment.body} action="Save"
          onSend={(body) => change({ type: "editComment", id: comment.id, body })} onCancel={() => setEditing(false)} />
      ) : (
        <ChatMarkdown text={comment.body} className={PROSE} />
      )}
      <Reactions subject={comment.id} reactions={comment.reactions} />
      <ConfirmDialog open={deleting} size="sm" title="Delete this comment?" action="Delete" variant="destructive"
        onConfirm={() => void change({ type: "deleteComment", id: comment.id })} onCancel={() => setDeleting(false)}>
        It is removed from GitHub for everyone.
      </ConfirmDialog>
    </Post>
  );
}

/** The reactions people left, each a switch for the viewer's own, and a way to add another. */
function Reactions({ subject, reactions }: { subject: string; reactions: GithubReaction[] }) {
  const { detail, repo, change, busy } = useOpenItem();
  const fixed = busy || !mayWrite(detail, repo);
  const [open, setOpen] = useState(false);
  const mine = (content: string) => reactions.some((reaction) => reaction.content === content && reaction.mine);
  const toggle = (content: string) => void change({ type: "react", subject, content, on: !mine(content) });
  const name = (content: string) => content.toLowerCase().replaceAll("_", " ");
  return (
    <div className="-ml-1.5 flex flex-wrap items-center gap-1">
      {reactions.filter((reaction) => reaction.count > 0).map((reaction) => (
        <Button key={reaction.content} variant="ghost" size="xs" disabled={fixed} aria-pressed={reaction.mine}
          aria-label={`${plural(reaction.count, name(reaction.content), name(reaction.content))}`}
          onClick={() => toggle(reaction.content)}
          className="tabular-nums text-muted-foreground aria-pressed:bg-row-active aria-pressed:text-foreground">
          <span aria-hidden>{reactionEmoji(reaction.content)}</span>
          {reaction.count}
        </Button>
      ))}
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <IconButton label="Add a reaction" disabled={fixed} className="text-subtle-foreground"><SmilePlus aria-hidden className="size-3.5" /></IconButton>
        </PopoverTrigger>
        <PopoverContent align="start" className="flex w-auto flex-row flex-wrap justify-center gap-0.5 p-1">
          {REACTIONS.map((content) => (
            <Button key={content} variant="ghost" size="icon-sm" aria-label={name(content)} aria-pressed={mine(content)}
              onClick={() => { setOpen(false); toggle(content); }} className="text-base aria-pressed:bg-row-active">
              {reactionEmoji(content)}
            </Button>
          ))}
        </PopoverContent>
      </Popover>
    </div>
  );
}

function Review({ review, threads, onQuote }: { review: GithubReview; threads: ReviewThread[]; onQuote: (body: string) => void }) {
  const { now } = useOpenItem();
  const verdict = reviewStyle(review.state);
  return (
    <Post author={review.author} when={ago(review.created, now)} menu={<PostMenu body={review.body} onQuote={onQuote} />}
      said={
        <span className={cn("flex items-center gap-1", TONE_TEXT[verdict.tone])}>
          {verdict.tone === "neutral" ? null : <StateGlyph icon={verdict.icon} tone={verdict.tone} size={14} />}
          {verdict.verb}
        </span>
      }>
      {review.body.trim() !== "" && <ChatMarkdown text={review.body} className={PROSE} />}
      {threads.map((thread) => <Thread key={thread.root.id} thread={thread} />)}
    </Post>
  );
}

/** A conversation on a line of the diff. A resolved one folds to its place in the code. */
function Thread({ thread: { root, replies } }: { thread: ReviewThread }) {
  const { change, busy } = useOpenItem();
  const state = root.thread;
  const [chosen, setOpen] = useState<boolean | null>(null);
  const [replying, setReplying] = useState(false);
  const open = chosen ?? !state?.resolved;
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <section className="flex min-w-0 flex-col overflow-hidden rounded-md bg-background">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}
        className="flex min-h-8 items-center gap-1.5 px-2.5 text-left text-xs hover:bg-row-hover">
        <Chevron aria-hidden size={14} className="shrink-0 text-subtle-foreground" />
        <PathName path={root.path} suffix={root.line === null ? "" : `:${root.line}`} />
        {root.outdated && <Tag>Outdated</Tag>}
        {state?.resolved && <Tag>Resolved</Tag>}
      </button>
      {open && (
        <>
          <Hunk hunk={root.hunk} />
          <div className="flex flex-col gap-4 p-3">
            {[root, ...replies].map((comment) => <ThreadComment key={comment.id} comment={comment} />)}
            {replying && state ? (
              <WriteBox label="Reply" action="Reply" onSend={(body) => change({ type: "reply", thread: state.id, body })} onCancel={() => setReplying(false)} />
            ) : state?.canReply || state?.canResolve ? (
              <div className="-ml-2 flex gap-1">
                {state.canReply && <Button size="xs" variant="ghost" onClick={() => setReplying(true)}>Reply</Button>}
                {state.canResolve && (
                  <Button size="xs" variant="ghost" disabled={busy}
                    onClick={() => void change({ type: "resolve", thread: state.id, on: !state.resolved }).then((done) => done && setOpen(null))}>
                    {state.resolved ? "Reopen thread" : "Resolve"}
                  </Button>
                )}
              </div>
            ) : null}
          </div>
        </>
      )}
    </section>
  );
}

function ThreadComment({ comment }: { comment: GithubReviewComment }) {
  const { now } = useOpenItem();
  return (
    <Post author={comment.author} when={ago(comment.created, now)}>
      <ChatMarkdown text={comment.body} className={PROSE} />
    </Post>
  );
}

/** A path cut from its folders when it does not fit, so the file's own name always shows. */
export function PathName({ path, suffix = "" }: { path: string; suffix?: string }) {
  const cut = path.lastIndexOf("/") + 1;
  return (
    <span title={path} className="flex min-w-0 flex-1 font-mono text-2sm">
      <span className="min-w-0 truncate text-subtle-foreground">{path.slice(0, cut)}</span>
      <span className="max-w-full shrink-0 truncate text-foreground">{path.slice(cut)}{suffix}</span>
    </span>
  );
}

function Hunk({ hunk }: { hunk: string }) {
  const lines = hunk.split("\n").slice(-6).filter(Boolean);
  if (lines.length === 0) return null;
  return (
    <div className="scroll-thumb overflow-x-auto font-mono text-2sm leading-5">
      <div className="w-max min-w-full">
        {lines.map((line, i) => (
          <div key={i} className={cn("px-2.5 whitespace-pre", line.startsWith("+") ? "bg-diff-added" : line.startsWith("-") ? "bg-diff-removed" : "")}>
            {line}
          </div>
        ))}
      </div>
    </div>
  );
}

/** What merely happened, in small type. A long run shows its last few and folds the rest. */
function Quiet({ entries }: { entries: Extract<ConversationRow, { type: "quiet" }>["entries"] }) {
  const { now } = useOpenItem();
  const [all, setAll] = useState(false);
  const hidden = all || entries.length <= QUIET_SHOWN + 1 ? 0 : entries.length - QUIET_SHOWN;
  return (
    <div className="flex flex-col gap-1.5">
      {hidden > 0 && (
        <button type="button" onClick={() => setAll(true)} className="self-start rounded-xs text-2sm text-subtle-foreground hover:text-foreground">
          Show {hidden} earlier events
        </button>
      )}
      {entries.slice(hidden).map((entry, index) =>
        entry.type === "commit" ? (
          <CommitRow key={`${entry.commit.short}-${index}`} commit={entry.commit} />
        ) : (
          <p key={index} className="flex flex-wrap items-center gap-x-1.5 text-2sm text-subtle-foreground wrap-anywhere">
            <span className="text-muted-foreground">{entry.event.actor}</span>
            <span className="min-w-0">{entry.event.what}</span>
            {entry.event.label && <LabelDot label={entry.event.label} />}
            <span>{ago(entry.event.created, now)}</span>
          </p>
        ),
      )}
    </div>
  );
}

/** One commit, opening on GitHub. */
export function CommitRow({ commit, detailed = false }: { commit: GithubCommit; detailed?: boolean }) {
  const { repo, now, openUrl } = useOpenItem();
  return (
    <button type="button" onClick={() => openUrl(`${repo.repo.url}/commit/${commit.short}`)} title={`Open ${commit.short} on GitHub`}
      className="group flex min-w-0 items-center gap-1.5 rounded-xs text-left text-2sm text-subtle-foreground">
      <GitCommitHorizontal aria-hidden size={14} className="shrink-0" />
      <span className={cn("min-w-0 truncate group-hover:underline", detailed ? "text-foreground" : "text-muted-foreground")}>{commit.headline}</span>
      <span className="ml-auto shrink-0 pl-2">{detailed ? `${commit.author}, ${ago(commit.created, now)}` : <span className="font-mono text-xs">{commit.short}</span>}</span>
    </button>
  );
}
