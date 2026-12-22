import type { ComponentProps, ReactNode } from "react";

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

/** Asks before something that cannot be taken back. However it closes it calls `onCancel`, after `onConfirm` when that was the answer. */
export function ConfirmDialog({
  open = true,
  size,
  title,
  children,
  action,
  variant,
  cancel = "Cancel",
  onConfirm,
  onCancel,
}: {
  open?: boolean;
  size?: "sm";
  title: string;
  /** What happens, in a sentence or two. */
  children: ReactNode;
  action: string;
  variant?: ComponentProps<typeof AlertDialogAction>["variant"];
  cancel?: string;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <AlertDialog open={open} onOpenChange={(next) => !next && onCancel()}>
      <AlertDialogContent size={size}>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{children}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{cancel}</AlertDialogCancel>
          <AlertDialogAction variant={variant} onClick={onConfirm}>{action}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
