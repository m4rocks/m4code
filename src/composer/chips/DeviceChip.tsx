import { ChevronDown, Plus, WifiOff } from "lucide-react";
import { useState } from "react";

import { notifyFailure } from "@/chat/actions";
import { DeviceIcon } from "@/components/DeviceIcon";
import { cn } from "@/lib/utils";
import { continueOnDevice, hasDestinationCheckpoint, SESSION_REPLICATION_CAPABILITY, useCheckpoint } from "@/runtime/relay";
import type { EnvironmentState } from "@/runtime/store";
import { runCommand } from "@/shell/commands/registry";
import { Command, CommandEmpty, CommandList } from "@/ui/command";
import { Popover, PopoverTrigger } from "@/ui/popover";
import { Spinner } from "@/ui/spinner";

import { ComposerChip } from "@/components/ComposerChip";
import { PickerAction, PickerContent, PickerFooter, PickerGroup, PickerRow, PickerSearch } from "@/components/picker";

const cannotReplicate = (env: EnvironmentState | undefined) =>
  env?.welcome != null && !env.welcome.host.capabilities.includes(SESSION_REPLICATION_CAPABILITY);

export function DeviceChip({
  environments,
  value,
  locked,
  remoteName,
  onPick,
  threadId,
  working,
}: {
  environments: readonly EnvironmentState[];
  value: string | null;
  locked: boolean;
  /** The owning device's name when it is not among `environments`: a desktop this client is not connected to. */
  remoteName?: string | null;
  onPick?: (hostId: string) => void;
  /** The open session, for continuing it on another device; null before a session starts. */
  threadId?: string | null;
  /** Whether the session is mid-turn, which blocks continuing it elsewhere. */
  working?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [continuing, setContinuing] = useState<string | null>(null);
  const owner = environments.find((env) => env.id === value);
  const checkpoint = useCheckpoint(locked ? (threadId ?? null) : null);

  // A picked host that is not among the connected environments stays the target (sticky); show it as unavailable
  // rather than substituting a connected device, which would misrepresent where the session would start.
  const missing = !locked && value !== null && owner === undefined;
  const chosen = missing ? null : (owner ?? (locked ? null : (environments[0] ?? null)));
  const name = chosen?.name ?? (locked ? remoteName : null);
  if (!name && !missing) return null;
  const offline = locked && owner?.status !== "open";

  const pick = async (id: string) => {
    setOpen(false);
    if (!locked) return onPick?.(id);
    if (!threadId || id === value || continuing) return;
    setContinuing(id);
    try {
      await continueOnDevice(threadId, id);
    } catch (cause) {
      notifyFailure("Could not continue on that device", cause);
    } finally {
      setContinuing(null);
    }
  };

  const reason = (env: EnvironmentState) => {
    if (env.status !== "open") return env.id === value ? "Current device · offline" : "Offline";
    if (!locked || env.id === value) return null;
    if (working && !offline) return "Session is working";
    if (offline && checkpoint === null && !(threadId && hasDestinationCheckpoint(env.id, threadId))) return "No checkpoint cached";
    if (cannotReplicate(env) || (!offline && cannotReplicate(owner))) return "Update m4code";
    if (env.welcome && !env.peers.some((peer) => peer.hostId === value && peer.linked)) return "Link these desktops first";
    return null;
  };

  // Two desktops can share a name, and then only the address tells them apart.
  const sharesName = (env: EnvironmentState) => environments.some((other) => other.id !== env.id && other.name === env.name);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild disabled={continuing !== null}>
        {missing ? (
          <ComposerChip tone="strip" aria-label="Device unavailable" title="The picked device is not connected">
            <WifiOff aria-hidden className="size-[13px] shrink-0 tight:size-[15px]" />
            <span className="max-w-36 truncate tight:sr-only">Device unavailable</span>
            <ChevronDown aria-hidden className="size-[11px] opacity-70 tight:hidden" />
          </ComposerChip>
        ) : (
          <ComposerChip tone="strip" aria-label={`Device: ${name!}`} title={locked ? "Continue on another device" : `Run session on ${name!}`}>
            {continuing ? <Spinner className="size-[13px] shrink-0 tight:size-[15px]" /> :
              <DeviceIcon name={name!} isLocal={chosen?.isLocal ?? false} className="size-[13px] shrink-0 tight:size-[15px]" />}
            <span className="max-w-36 truncate tight:sr-only">{name!}</span>
            <ChevronDown aria-hidden className="size-[11px] opacity-70 tight:hidden" />
          </ComposerChip>
        )}
      </PopoverTrigger>
      <PickerContent className="w-[300px]">
        <Command defaultValue={chosen?.id ?? ""} className="min-h-0 flex-1">
          {environments.length > 4 ? <PickerSearch placeholder="Search devices" /> : null}
          <CommandList className="min-h-0 flex-1">
            <CommandEmpty className="py-4 text-center text-[13px] text-subtle-foreground">No devices connected.</CommandEmpty>
            <PickerGroup heading={locked ? "Continue on device" : "Run on device"}>
              {locked && !owner && name && (
                <PickerRow disabled value={value ?? "offline"} icon={<DeviceIcon name={name} isLocal={false} />} title={name}
                  detail="Current device · offline" selected />
              )}
              {environments.map((env) => {
                const unavailable = reason(env);
                return (
                  <PickerRow
                    key={env.id}
                    value={env.id}
                    keywords={[env.name, env.address ?? ""]}
                    disabled={unavailable !== null || (locked && env.id === value)}
                    onSelect={() => void pick(env.id)}
                    icon={<DeviceIcon name={env.name} isLocal={env.isLocal} />}
                    title={env.name}
                    badge={<span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", env.status === "open" ? "bg-state-open" : env.status === "offline" ? "bg-destructive" : "bg-warning")} />}
                    detail={unavailable ?? (env.isLocal ? "This computer" : sharesName(env) && env.address ? env.address : "Connected")}
                    selected={env.id === chosen?.id}
                  />
                );
              })}
            </PickerGroup>
            {offline && checkpoint !== null && (
              <p className="px-4.5 pb-2 text-[12.5px] text-subtle-foreground">
                Checkpoint from {new Date(checkpoint).toLocaleString([], { dateStyle: "short", timeStyle: "short" })}
              </p>
            )}
          </CommandList>
        </Command>
        <PickerFooter>
          <PickerAction
            onClick={() => {
              setOpen(false);
              runCommand("settings.devices");
            }}
          >
            <Plus aria-hidden />
            Connect another device…
          </PickerAction>
        </PickerFooter>
      </PickerContent>
    </Popover>
  );
}
