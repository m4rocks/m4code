import { useState } from "react";
import { toast } from "sonner";

import { TitleAndBodyDialog } from "@/components/TitleAndBodyDialog";
import { messageOf } from "@/lib/errors";
import { api } from "@/runtime/api";
import { useShellLayout } from "@/shell/layout";
import { Checkbox } from "@/ui/checkbox";
import { Label } from "@/ui/label";

/** Opens a pull request for the pushed branch, under the session's name until the user writes a better one. */
export function CreatePullRequest({ cwd, hostId, branch, threadId, title, onClose }: {
  cwd: string;
  hostId: string | null;
  branch: string;
  threadId: string | null;
  title: string;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState(false);
  const create = async (title: string, body: string) => {
    try {
      const url = await api.createPr(cwd, title, body, draft, threadId ?? undefined, hostId);
      const number = Number(/\/pull\/(\d+)/.exec(url)?.[1]);
      toast.success("Pull request created", { description: url });
      if (number > 0) useShellLayout.getState().openSplit({ kind: "github", cwd, item: { pull: true, number } });
      return true;
    } catch (cause) {
      toast.error("Could not create the pull request", { description: messageOf(cause) });
      return false;
    }
  };
  return (
    <TitleAndBodyDialog
      heading="Create a pull request"
      description={`From ${branch} into the repository's default branch.`}
      title={title}
      placeholder="What changed, and how it was checked"
      onCreate={create}
      onClose={onClose}
    >
      <Label className="font-normal text-muted-foreground">
        <Checkbox checked={draft} onCheckedChange={(on) => setDraft(on === true)} />
        Open as a draft
      </Label>
    </TitleAndBodyDialog>
  );
}
