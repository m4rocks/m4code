import { TriangleAlert } from "lucide-react";
import { useState, type FormEvent } from "react";
import { toast } from "sonner";

import { messageOf } from "@/lib/errors";
import { joinNetwork } from "@/runtime/network";
import { useAppStore } from "@/runtime/store";
import { Button } from "@/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/ui/dialog";
import { Spinner } from "@/ui/spinner";

import { NetworkAccessQuestion, networkMergeNotice, useAccessPreset } from "./AccessChoice";

export interface NetworkJoinTarget {
  hostId: string;
  anchorId?: string;
  name: string;
  address: string | null;
  initialHeadless?: boolean;
}

/** The one access question and waiting view shared by the join dialog and the network banner. */
export function NetworkJoinQuestion({
  target,
  mergeSides,
  onClose,
  onJoined,
  onWaiting,
}: {
  target: NetworkJoinTarget;
  mergeSides?: { first: string; second: string };
  onClose: () => void;
  onJoined: () => void;
  onWaiting?: () => void;
}) {
  const { access, chooseAccess } = useAccessPreset({
    address: target.address,
    initialHeadless: target.initialHeadless === true,
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [waiting, setWaiting] = useState(false);
  const environments = useAppStore((state) => state.environments);
  const merge = mergeSides === undefined ? null : networkMergeNotice(environments, mergeSides.first, mergeSides.second);

  const title = `Add ${target.name} to your network`;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    const request =
      target.anchorId === undefined
        ? joinNetwork(target.hostId, access)
        : joinNetwork(target.hostId, access, target.anchorId);
    void request
      .then((result) => {
        if (result === "waiting") {
          onWaiting?.();
          setWaiting(true);
          return;
        }
        onJoined();
      })
      .catch((err: unknown) => setError(messageOf(err)))
      .finally(() => setBusy(false));
  };

  if (waiting) {
    return (
      <>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{target.name} joins as soon as both computers are online.</DialogDescription>
        </DialogHeader>
        <div className="flex justify-end">
          <Button type="button" size="sm" variant="secondary" onClick={onClose}>
            Close
          </Button>
        </div>
      </>
    );
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription>Can it control your other computers?</DialogDescription>
      </DialogHeader>
      <form onSubmit={submit} className="flex flex-col gap-4">
        <NetworkAccessQuestion
          legend={`What ${target.name || "it"} may do`}
          hideLegend
          value={access}
          onChange={chooseAccess}
          disabled={busy}
        />
        {merge !== null && (
          <p className="text-[13px] leading-relaxed text-muted-foreground">{merge}</p>
        )}
        {error !== null && (
          <p role="alert" className="flex items-start gap-1.5 text-xs text-destructive">
            <TriangleAlert aria-hidden className="mt-0.5 size-[15px] shrink-0" />
            <span>{error}</span>
          </p>
        )}
        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <Button type="button" variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" disabled={busy} className="gap-1.5">
            {busy && <Spinner className="size-[15px]" />}
            Add to network
          </Button>
        </div>
      </form>
    </>
  );
}

/** Asks the access question for a computer that is connected to this client but not in the network yet. */
export function JoinNetworkDialog({
  target,
  onClose,
  onDone,
}: {
  target: NetworkJoinTarget | null;
  onClose: () => void;
  onDone: () => void;
}) {
  return (
    <Dialog open={target !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-md">
        {target !== null && (
          <NetworkJoinQuestion
            key={target.hostId}
            target={target}
            mergeSides={
              target.anchorId === undefined ? undefined : { first: target.anchorId, second: target.hostId }
            }
            onClose={onClose}
            onJoined={() => {
              onDone();
              toast.success(`Added ${target.name} to your network`);
              onClose();
            }}
            onWaiting={onDone}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}
