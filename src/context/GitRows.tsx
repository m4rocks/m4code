import { GitPullRequest, Loader2 } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { messageOf } from "@/lib/errors";
import { api } from "@/runtime/api";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/ui/dialog";
import { Input } from "@/ui/input";
import { PanelRow } from "@/ui/panel";
import { Textarea } from "@/ui/textarea";

/**
 * Opening a pull request for this folder's branch, beside commit and push. The host's `git.createPr` runs `gh`, so
 * `gh` decides what happens; this file draws the row and its dialog and says what went wrong.
 */

/** A pull request for this folder's branch: the title and body are yours to write, and the URL comes back as a toast. */
export function CreatePrRow({ cwd, threadId }: { cwd: string; threadId: string | null }) {
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);

  const create = async () => {
    if (title.trim() === "") return;
    setBusy(true);
    try {
      const url = await api.createPr(cwd, title.trim(), body, threadId ?? undefined);
      toast.success("Pull request opened", { description: url });
      setOpen(false);
      setTitle("");
      setBody("");
    } catch (cause) {
      toast.error("Could not open the pull request", { description: messageOf(cause) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <PanelRow onClick={() => setOpen(true)}>
        <GitPullRequest aria-hidden className="size-[14px] shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate text-foreground">Create pull request…</span>
      </PanelRow>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="w-[520px] max-w-[92vw]">
          <DialogHeader>
            <DialogTitle>Create a pull request</DialogTitle>
            <DialogDescription>The branch must be pushed first; `gh` opens the request in this repository.</DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-2">
            <Input aria-label="Pull request title" placeholder="Title" value={title} onChange={(event) => setTitle(event.target.value)} />
            <Textarea aria-label="Pull request body" placeholder="What changed, and why" rows={6} value={body} onChange={(event) => setBody(event.target.value)} />
          </div>
          <DialogFooter>
            <button
              type="button"
              disabled={busy || title.trim() === ""}
              onClick={() => void create()}
              className="inline-flex h-8 items-center gap-1.5 rounded-md bg-primary px-3 text-[12.5px] font-medium text-primary-foreground outline-none transition-colors hover:bg-primary-hover disabled:pointer-events-none disabled:opacity-40"
            >
              {busy ? <Loader2 aria-hidden className="size-3.5 animate-spin" /> : null}
              Create pull request
            </button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
