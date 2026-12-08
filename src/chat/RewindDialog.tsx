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

/**
 * The one confirmation every rewind goes through, so no two of them promise different things. The host truncates
 * the conversation on every `threads.rewind` and restores the files only when `files` is set, so the sentence
 * states the truncation outright and the checkbox offers the files.
 */
export function RewindDialog({
  open,
  title,
  prompt = null,
  restoreFiles,
  onRestoreFilesChange,
  busy = false,
  onConfirm,
  onOpenChange,
}: {
  open: boolean;
  title: string;
  /** First line of the turn's prompt, when there is one, so the reader knows which turn this is. */
  prompt?: string | null;
  restoreFiles: boolean;
  onRestoreFilesChange: (next: boolean) => void;
  busy?: boolean;
  onConfirm: () => void;
  onOpenChange: (open: boolean) => void;
}) {
  const preview = prompt?.trim() ?? "";
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent size="sm">
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>
            Rewind to before this turn: the messages after it are removed.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <div className="flex flex-col gap-2">
          <label className="flex items-center gap-2 text-xs text-foreground">
            <input
              type="checkbox"
              checked={restoreFiles}
              onChange={(event) => onRestoreFilesChange(event.currentTarget.checked)}
              className="size-3.5 accent-primary"
            />
            Also restore the files to how they were
          </label>
          {preview !== "" ? (
            <p className="rounded-md bg-inset px-2 py-1 text-[10px] leading-4 text-subtle-foreground">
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
