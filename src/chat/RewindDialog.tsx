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
  // Messages sent before the composer stopped escaping markdown hold `ask\_user`; the preview shows what was typed.
  const preview = (prompt?.trim() ?? "").replace(/\\([\\`*_[\]~])/g, "$1");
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
