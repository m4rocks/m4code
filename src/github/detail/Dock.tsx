import { ChevronDown } from "lucide-react";
import { useState, type Dispatch, type SetStateAction } from "react";

import { ConfirmDialog } from "@/components/ConfirmDialog";
import { cn } from "@/lib/utils";
import { Button } from "@/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/ui/dropdown-menu";
import { Textarea } from "@/ui/textarea";

import { TONE_TEXT } from "../parts";
import { useOpenItem } from "./actions";
import { branchAction, closeChoices, mayWrite, mergeStatus, type CloseChoice, type MergeStatus } from "./detail.logic";
import { MergeDialog } from "./MergeDialog";
import { sendsOnEnter } from "./WriteBox";

/**
 * What stays at the foot of an open item: where its merge stands, one box to write in, and the few things to do next.
 * What is written goes along with whichever button is pressed, so "close with a comment" and "request changes" need no
 * forms of their own.
 */
export function Dock({ draft, onDraft, onShowChecks }: { draft: string; onDraft: Dispatch<SetStateAction<string>>; onShowChecks: () => void }) {
  const { detail, repo, busy, change } = useOpenItem();
  const { item, pr } = detail;
  const [merging, setMerging] = useState(false);
  const [deleting, setDeleting] = useState(false);
  /** Closing with the branch, while it is asked about. */
  const [closing, setClosing] = useState<CloseChoice | null>(null);

  const writes = mayWrite(detail, repo);
  const written = writes && draft.trim() !== "";
  const status = mergeStatus(detail);
  // Closed or merged elsewhere while the dialog was open: it must not come back by itself after a reopen.
  if (merging && status === null) setMerging(false);
  const closes = closeChoices(detail, repo);
  const branch = branchAction(detail, repo);
  const reviews = writes && pr !== null && item.state === "open" && item.author !== repo.info.viewer;
  const merges = pr !== null && item.state === "open" && !item.draft && repo.info.canWrite;

  /** Empties the box, unless more was written while the last of it was on its way. */
  const sent = () => onDraft((now) => (now === draft ? "" : now));
  /** Whether there was nothing to say, or it was said. */
  const sayDraft = async () => {
    if (!written) return true;
    const said = await change({ type: "comment", body: draft.trim() });
    if (said) sent();
    return said;
  };
  const close = async ({ notPlanned, deleteBranch }: CloseChoice) => {
    if ((await sayDraft()) && (await change({ type: "close", notPlanned })) && deleteBranch) await change({ type: "deleteBranch" });
  };
  const review = async (verdict: "approve" | "requestChanges") => {
    if (pr !== null && (await change({ type: "review", verdict, body: draft.trim(), head: pr.headOid }))) sent();
  };
  const withComment = (label: string) =>
    written ? `Comment${label.includes(" and ") ? "," : " and"} ${label[0].toLowerCase()}${label.slice(1)}` : label;

  const actions = closes.length > 0 || detail.canReopen || branch !== null || reviews || merges || written;
  if (!writes && !actions) return <p className="shrink-0 px-4 py-3 text-[13px] text-subtle-foreground">This conversation is locked.</p>;

  return (
    <div className="shrink-0 bg-card-header/60">
      <div className="mx-auto flex w-full max-w-[760px] flex-col gap-2 p-2.5">
        {status && <StatusLine status={status} onShowChecks={onShowChecks} />}
        {writes && (
          <Textarea
            aria-label="Add a comment"
            placeholder="Leave a comment"
            value={draft}
            onChange={(event) => onDraft(event.target.value)}
            onKeyDown={sendsOnEnter(() => !busy && void sayDraft())}
            className="max-h-[30dvh] min-h-9 resize-none bg-background py-1.5 text-sm dark:bg-background"
          />
        )}
        {actions && (
          <div className="flex flex-wrap items-center gap-1.5">
            {closes.length === 1 && (
              <Button size="sm" variant="secondary" disabled={busy} onClick={() => void close(closes[0])}>{written ? "Comment and close" : "Close"}</Button>
            )}
            {closes.length > 1 && (
              <ActionMenu label="Close" busy={busy} entries={closes.map((choice) => ({ label: withComment(choice.label), onSelect: () => (choice.deleteBranch ? setClosing(choice) : void close(choice)) }))} />
            )}
            {detail.canReopen && item.state === "closed" && (
              <Button size="sm" variant="secondary" disabled={busy} onClick={() => void sayDraft().then((said) => said && change({ type: "reopen" }))}>
                {withComment("Reopen")}
              </Button>
            )}
            {branch === "delete" && <Button size="sm" variant="secondary" disabled={busy} onClick={() => setDeleting(true)}>Delete branch</Button>}
            {branch === "restore" && (
              <Button size="sm" variant="secondary" disabled={busy} onClick={() => void change({ type: "restoreBranch" })}>Restore branch</Button>
            )}
            {reviews && (
              <ActionMenu label="Review" busy={busy} entries={[
                { label: "Approve", onSelect: () => void review("approve") },
                { label: "Request changes", hint: written ? undefined : "Write what should change first", onSelect: () => void review("requestChanges") },
              ]} />
            )}
            <span className="flex-1" />
            {written && <Button size="sm" disabled={busy} onClick={() => void sayDraft()}>Comment</Button>}
            {merges && (
              <Button size="sm" variant={!written && status?.canMerge && status.tone === "open" ? "default" : "secondary"} disabled={busy || !(status?.canMerge || pr.canAutoMerge)} onClick={() => setMerging(true)}>
                Merge
              </Button>
            )}
          </div>
        )}
      </div>
      {merging && status && <MergeDialog status={status} onClose={() => setMerging(false)} />}
      <DeleteBranchDialog open={deleting} onClose={() => setDeleting(false)} />
      <DeleteBranchDialog open={closing !== null} onClose={() => setClosing(null)} onConfirm={() => closing && void close(closing)} />
    </div>
  );
}

/** Asks first, and says what else goes with the branch. */
export function DeleteBranchDialog({ open, onClose, onConfirm }: {
  open: boolean;
  onClose: () => void;
  /** Instead of only deleting the branch. */
  onConfirm?: () => void;
}) {
  const { detail: { item }, change } = useOpenItem();
  return (
    <ConfirmDialog open={open} size="sm" title="Delete this branch?" action="Delete branch" variant="destructive"
      onConfirm={onConfirm ?? (() => void change({ type: "deleteBranch" }))} onCancel={onClose}>
      <span className="font-mono text-[13px] wrap-anywhere">{item.head}</span> is deleted on GitHub.{" "}
      {item.state === "open" ? "That closes this pull request." : "You can restore it from here."} Copies on your machines stay.
    </ConfirmDialog>
  );
}

function ActionMenu({ label, busy, entries }: { label: string; busy: boolean; entries: { label: string; hint?: string; onSelect: () => void }[] }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button size="sm" variant="secondary" disabled={busy} className="gap-1">
          {label}
          <ChevronDown aria-hidden className="size-3.5 text-subtle-foreground" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" side="top" className="min-w-52">
        {entries.map((entry) => (
          <DropdownMenuItem key={entry.label} disabled={entry.hint !== undefined} onSelect={entry.onSelect}>
            <span className="flex flex-col">
              {entry.label}
              {entry.hint && <span className="text-xs text-subtle-foreground">{entry.hint}</span>}
            </span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function StatusLine({ status, onShowChecks }: { status: MergeStatus; onShowChecks: () => void }) {
  const { detail, repo, busy, change, ask } = useOpenItem();
  const pr = detail.pr!;
  const fixes: Record<NonNullable<MergeStatus["fix"]>, { label: string; allowed: boolean; run: () => void }> = {
    ready: { label: "Ready for review", allowed: detail.mine || repo.info.canWrite, run: () => void change({ type: "draft", id: detail.item.id, on: false }) },
    conflicts: { label: "Resolve with an agent", allowed: ask !== undefined, run: () => ask?.("conflicts") },
    checks: { label: "See checks", allowed: true, run: onShowChecks },
    update: { label: "Update branch", allowed: pr.canUpdateBranch, run: () => void change({ type: "updateBranch", head: pr.headOid }) },
    cancelAuto: { label: "Cancel", allowed: repo.info.canWrite, run: () => void change({ type: "autoMerge", id: detail.item.id, method: null }) },
  };
  const fix = status.fix === null ? null : fixes[status.fix];
  return (
    <div className="flex min-h-6 items-center gap-2 px-1 text-[13px]">
      <span aria-hidden className={cn("size-2 shrink-0 rounded-full bg-current", TONE_TEXT[status.tone])} />
      <span className="min-w-0 flex-1 text-foreground">{status.text}</span>
      {fix?.allowed && <Button size="xs" variant="ghost" disabled={busy} onClick={fix.run} className="text-[13px]">{fix.label}</Button>}
    </div>
  );
}
