import { TriangleAlert } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import { DeviceIcon } from "@/components/DeviceIcon";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { messageOf } from "@/lib/errors";
import { runCommand } from "@/shell/commands/registry";
import type { AccessConflict } from "@/runtime/network";
import { removeFromNetwork, settleAccess, useAccessConflicts } from "@/runtime/network";
import { useAppStore, type EnvironmentState } from "@/runtime/store";
import { Button } from "@/ui/button";

function hostNameOf(environments: Record<string, EnvironmentState>, hostId: string): string {
  const env = environments[hostId];
  if (env?.name) return env.name;
  for (const other of Object.values(environments)) {
    const peer = other.peers.find((entry) => entry.hostId === hostId);
    if (peer?.hostName) return peer.hostName;
  }
  return hostId;
}

/**
 * The warning shown in Devices when two computers contradict each other about access. The trust choice settles the
 * conflict first, then offers to remove the computer the user did not trust.
 */
export function AccessConflictNotice({
  conflict,
  onRemoved,
}: {
  conflict: AccessConflict | null;
  onRemoved?: () => void;
}) {
  const environments = useAppStore((state) => state.environments);
  const [pendingRemoval, setPendingRemoval] = useState<{ hostId: string; name: string } | null>(null);

  const firstName = conflict === null ? "" : hostNameOf(environments, conflict.firstId);
  const secondName = conflict === null ? "" : hostNameOf(environments, conflict.secondId);

  const choose = (trustedId: string, otherId: string, otherName: string) => {
    settleAccess(trustedId, otherId);
    setPendingRemoval({ hostId: otherId, name: otherName });
  };

  const remove = () => {
    if (pendingRemoval === null) return;
    const target = pendingRemoval;
    setPendingRemoval(null);
    void removeFromNetwork(target.hostId)
      .then(() => {
        toast.success(`Removed ${target.name} from the network`);
        onRemoved?.();
      })
      .catch((err: unknown) =>
        toast.error(`Cannot remove ${target.name}`, { description: messageOf(err) }),
      );
  };

  return (
    <>
      {conflict !== null && (
        <section
          role="alert"
          className="flex flex-col gap-3 rounded-[var(--panel-radius)] border border-border/60 bg-notice px-4 py-3 text-[13px] leading-snug text-warning"
        >
          <div className="flex items-start gap-2">
            <TriangleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0" />
            <div className="min-w-0">
              <h3 className="font-medium">
                {firstName} and {secondName} disagree about who is in control
              </h3>
              <p className="mt-1">
                One of them may be compromised. Choose the computer you trust. The other one loses its say here until
                you remove it or give it access again.
              </p>
            </div>
          </div>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <Button
              type="button"
              variant="secondary"
              className="h-auto min-h-8 w-full min-w-0 justify-start gap-2 py-2 text-left whitespace-normal"
              onClick={() => choose(conflict.firstId, conflict.secondId, secondName)}
            >
              <DeviceIcon hostId={conflict.firstId} name={firstName} className="size-[15px] shrink-0" />
              <span className="min-w-0 break-words">Trust {firstName}</span>
            </Button>
            <Button
              type="button"
              variant="secondary"
              className="h-auto min-h-8 w-full min-w-0 justify-start gap-2 py-2 text-left whitespace-normal"
              onClick={() => choose(conflict.secondId, conflict.firstId, firstName)}
            >
              <DeviceIcon hostId={conflict.secondId} name={secondName} className="size-[15px] shrink-0" />
              <span className="min-w-0 break-words">Trust {secondName}</span>
            </Button>
          </div>
        </section>
      )}
      {pendingRemoval !== null && (
        <ConfirmDialog
          size="sm"
          title={`Remove ${pendingRemoval.name} from the network?`}
          action="Remove from network"
          cancel="Keep it"
          variant="destructive"
          onConfirm={remove}
          onCancel={() => setPendingRemoval(null)}
        >
          Every computer revokes its access. It needs a new code to come back.
        </ConfirmDialog>
      )}
    </>
  );
}

/**
 * App-wide notices for new access conflicts. Mount once beside the app shell so a conflict is still reported when
 * Settings is closed.
 */
export function AccessConflictToasts() {
  const conflicts = useAccessConflicts();
  const seen = useRef(new Set<string>());

  useEffect(() => {
    for (const conflict of conflicts) {
      const key =
        conflict.firstId < conflict.secondId
          ? `${conflict.firstId}\u0000${conflict.secondId}`
          : `${conflict.secondId}\u0000${conflict.firstId}`;
      if (seen.current.has(key)) continue;
      seen.current.add(key);
      toast.warning("Two computers disagree about who is in control", {
        action: { label: "Review", onClick: () => runCommand("settings.devices") },
      });
    }
  }, [conflicts]);

  return null;
}
