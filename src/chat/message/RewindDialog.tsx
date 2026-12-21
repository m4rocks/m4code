import { useEffect, useState } from "react";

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
import { Checkbox } from "@/ui/checkbox";

/**
 * The one confirmation every rewind goes through, so no two of them promise different things. The host truncates
 * the conversation on every `threads.rewind` and restores the files only when `files` is set, so the sentence
 * states the truncation outright and the checkbox offers the files.
 */
export function RewindDialog({
  open,
  threadId,
  ordinal,
  title,
  prompt = null,
  restoreFiles,
  onRestoreFilesChange,
  busy = false,
  onConfirm,
  onOpenChange,
}: {
  open: boolean;
  threadId: string;
  /** The checkpoint the files would go back to. */
  ordinal: number;
  title: string;
  /** First line of the turn's prompt, when there is one, so the reader knows which turn this is. */
  prompt?: string | null;
  restoreFiles: boolean;
  onRestoreFilesChange: (next: boolean) => void;
  busy?: boolean;
  onConfirm: () => void;
  onOpenChange: (open: boolean) => void;
}) {
  // Messages sent before the composer stopped escaping markdown hold `ask\_user`; the preview shows what was typed.
  const preview = (prompt?.trim() ?? "").replace(/\\([\\`*_[\]~])/g, "$1");
  // Restoring puts the whole folder back, edits of the reader's own and other sessions' included, so it says which.
  const [files, setFiles] = useState<string[] | null>(null);
  useEffect(() => {
    let cancelled = false;
    api.checkpointFiles(threadId, ordinal).then(
      (found) => !cancelled && setFiles(found),
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [threadId, ordinal]);
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>
            Rewind to before this turn: the messages after it are removed.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <div className="flex flex-col gap-2">
          <label className="flex items-center gap-2 text-xs text-foreground">
            <Checkbox checked={restoreFiles} onCheckedChange={(checked) => onRestoreFilesChange(checked === true)} />
            Also restore the files to how they were
          </label>
          {restoreFiles && files !== null ? (
            <div className="rounded-md bg-inset px-2 py-1.5 text-xs leading-4 text-subtle-foreground">
              {files.length === 0 ? (
                "No file has changed since."
              ) : (
                <>
                  <p>
                    {files.length === 1 ? "1 file goes back" : `${files.length} files go back`}, including changes you or
                    another session made since:
                  </p>
                  <ul className="mt-1 max-h-32 overflow-y-auto font-mono text-[11px] text-foreground">
                    {files.map((file) => (
                      <li key={file} className="truncate" title={file}>
                        {file}
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </div>
          ) : null}
          {preview !== "" ? (
            <p className="line-clamp-3 rounded-md bg-inset px-2 py-1 text-xs leading-4 text-subtle-foreground">
              {preview}
            </p>
          ) : null}
        </div>
        <AlertDialogFooter>
          <AlertDialogCancel>Keep the conversation</AlertDialogCancel>
          <AlertDialogAction variant="destructive" disabled={busy} onClick={onConfirm}>
            Rewind
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
