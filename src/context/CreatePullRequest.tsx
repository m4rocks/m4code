import { useState } from "react";
import { toast } from "sonner";

import { messageOf } from "@/lib/errors";
import { api } from "@/runtime/api";
import { useShellLayout } from "@/shell/layout";
import { Button } from "@/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/ui/dialog";
import { Input } from "@/ui/input";
import { Label } from "@/ui/label";
import { Spinner } from "@/ui/spinner";
import { Textarea } from "@/ui/textarea";

/** Opens a pull request for the pushed branch, under the session's name until the user writes a better one. */
export function CreatePullRequest({ cwd, hostId, branch, threadId, title: suggested, onClose }: {
  cwd: string;
  hostId: string | null;
  branch: string;
  threadId: string | null;
  title: string;
  onClose: () => void;
}) {
  const [title, setTitle] = useState(suggested);
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  const create = async () => {
    setBusy(true);
    try {
      const url = await api.createPr(cwd, title, body, threadId ?? undefined, hostId);
      const number = Number(/\/pull\/(\d+)/.exec(url)?.[1]);
      toast.success("Pull request created", { description: url });
      if (number > 0) useShellLayout.getState().openSplit({ kind: "github", cwd, item: { pull: true, number } });
      onClose();
    } catch (cause) {
      toast.error("Could not create the pull request", { description: messageOf(cause) });
      setBusy(false);
    }
  };
  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Create a pull request</DialogTitle>
          <DialogDescription>From {branch} into the repository's default branch.</DialogDescription>
        </DialogHeader>
        <form className="flex flex-col gap-3" onSubmit={(event) => {
          event.preventDefault();
          if (!busy && title.trim() !== "") void create();
        }}>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="pr-title">Title</Label>
            <Input id="pr-title" autoFocus value={title} onChange={(event) => setTitle(event.target.value)} />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="pr-body">Description</Label>
            <Textarea id="pr-body" rows={5} value={body} onChange={(event) => setBody(event.target.value)} placeholder="What changed, and how it was checked" />
          </div>
          <Button type="submit" className="self-end" disabled={busy || title.trim() === ""}>
            {busy && <Spinner />}Create
          </Button>
        </form>
      </DialogContent>
    </Dialog>
  );
}
