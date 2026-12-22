import { toast } from "sonner";

import { messageOf } from "@/lib/errors";
import type { WorktreeLeftovers } from "@/protocol/WorktreeLeftovers";
import { api } from "@/runtime/api";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/ui/alert-dialog";

import type { Question } from "./worktree.logic";

/** A question about a worktree, and what confirming it does. */
export interface Asking extends Question {
  act: () => void;
}

/** What removing the worktree in `folder` would throw away; null, with the reason in a toast, when it cannot go. */
export async function inspectRemoval(name: string, folder: string, mainCheckout: string | null, hostId?: string | null): Promise<WorktreeLeftovers | null> {
  try {
    const left = await api.inspectWorktree(folder, mainCheckout, hostId);
    if (!left.running) return left;
    toast.error(`“${left.running.title}” is in ${name}`, {
      description: "Switch it to another worktree, or stop it, first.",
    });
  } catch (cause) {
    toast.error(`Could not look at ${name}`, { description: messageOf(cause) });
  }
  return null;
}

export function WorktreeQuestion({ asking, onClose }: { asking: Asking | null; onClose: () => void }) {
  if (asking === null) return null;
  return (
    <AlertDialog open onOpenChange={(next) => !next && onClose()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{asking.title}</AlertDialogTitle>
          <AlertDialogDescription>{asking.body}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant={asking.danger ? "destructive" : undefined}
            onClick={() => {
              onClose();
              asking.act();
            }}
          >
            {asking.confirm}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
