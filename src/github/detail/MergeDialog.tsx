import { useState } from "react";

import { Button } from "@/ui/button";
import { Checkbox } from "@/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/ui/dialog";
import { Label } from "@/ui/label";

import { useOpenItem } from "./actions";
import { canDeleteBranch, mergeMethods, type MergeStatus } from "./detail.logic";

/** How to merge, asked once: a merge cannot be taken back. When GitHub would refuse it now, it offers to wait instead. */
export function MergeDialog({ status, onClose }: { status: MergeStatus; onClose: () => void }) {
  const { detail, repo, busy, change } = useOpenItem();
  const { item } = detail;
  const pr = detail.pr!;
  const methods = mergeMethods(repo);
  const [method, setMethod] = useState(methods[0]?.method ?? "merge");
  const [deleteBranch, setDeleteBranch] = useState(false);
  // As it was when the question was asked: a refresh behind the dialog must not swap in a commit nobody looked at, nor
  // turn waiting into merging under the pointer.
  const [{ now, head, text }] = useState({ now: status.canMerge, head: pr.headOid, text: status.text });
  const deletable = now && !repo.info.deleteBranchOnMerge && canDeleteBranch(detail, repo);

  const merge = async () => {
    const done = await change(now ? { type: "merge", method, head } : { type: "autoMerge", id: item.id, method });
    if (!done) return;
    onClose();
    if (deletable && deleteBranch) await change({ type: "deleteBranch" });
  };

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{now ? `Merge #${item.number} into ${item.base}` : `Merge #${item.number} once it is ready`}</DialogTitle>
          <DialogDescription>{text}.</DialogDescription>
        </DialogHeader>
        <div role="group" aria-label="How to merge" className="flex gap-1">
          {methods.map((entry) => (
            <Button key={entry.method} variant="ghost" size="sm" aria-pressed={method === entry.method} onClick={() => setMethod(entry.method)}
              className="flex-1 bg-row-hover font-normal text-muted-foreground aria-pressed:bg-row-active aria-pressed:font-medium aria-pressed:text-foreground">
              {entry.label}
            </Button>
          ))}
        </div>
        {deletable && (
          <Label className="font-normal text-muted-foreground">
            <Checkbox checked={deleteBranch} onCheckedChange={(on) => setDeleteBranch(on === true)} />
            <span className="min-w-0 truncate leading-normal">Delete {item.head} afterwards</span>
          </Label>
        )}
        <DialogFooter>
          <Button variant="ghost" disabled={busy} onClick={onClose}>Cancel</Button>
          <Button disabled={busy} onClick={() => void merge()}>{now ? "Merge" : "Merge when ready"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
