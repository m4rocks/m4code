import { ChevronDown, Plus, WifiOff } from "lucide-react";
import { useState } from "react";

import { notifyFailure } from "@/chat/actions";
import { DeviceIcon } from "@/components/DeviceIcon";
import { cn } from "@/lib/utils";
import { continueOnDevice, hasDestinationCheckpoint, SESSION_REPLICATION_CAPABILITY, useCheckpoint } from "@/runtime/relay";
import { orderEnvironments, useAppStore, type EnvironmentState } from "@/runtime/store";
import { runCommand } from "@/shell/commands/registry";
import { Command, CommandEmpty, CommandList } from "@/ui/command";
import { Popover, PopoverTrigger } from "@/ui/popover";
import { Spinner } from "@/ui/spinner";

import { ComposerChip } from "@/components/ComposerChip";
import { PickerAction, PickerContent, PickerFooter, PickerGroup, PickerRow, PickerSearch } from "@/components/picker";

const EMPTY_ENVIRONMENTS: Record<string, EnvironmentState> = {};

const cannotReplicate = (env: EnvironmentState | undefined) =>
  env?.welcome != null && !env.welcome.host.capabilities.includes(SESSION_REPLICATION_CAPABILITY);

/** The list inside the popover, mounted only while the popover content is present. */
function DeviceChipRows({
  environments,
  chosen,
  locked,
  value,
  name,
  offline,
  checkpoint,
  working,
  threadId,
  onPick,
  onConnectAnother,
}: {
  environments: readonly EnvironmentState[];
  chosen: EnvironmentState | null;
  locked: boolean;
  value: string | null;
  name: string | null | undefined;
  offline: boolean;
  checkpoint: number | null;
  working: boolean;
  threadId: string | null | undefined;
  onPick: (id: string) => void;
  onConnectAnother: () => void;
}) {
  const owner = environments.find((env) => env.id === value);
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
    <>
      <Command defaultValue={chosen?.id ?? ""} className="min-h-0 flex-1">
        {environments.length > 4 ? <PickerSearch placeholder="Search devices" /> : null}
        <CommandList className="min-h-0 flex-1">
          <CommandEmpty className="py-4 text-center text-2sm text-subtle-foreground">No devices connected.</CommandEmpty>
          <PickerGroup heading={locked ? "Continue on device" : "Run on device"}>
            {locked && !owner && name && (
              <PickerRow disabled value={value ?? "offline"} icon={<DeviceIcon hostId={value} name={name} />} title={name}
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
                  onSelect={() => onPick(env.id)}
                  icon={<DeviceIcon hostId={env.id} name={env.name} />}
                  title={env.name}
                  badge={<span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", env.status === "open" ? "bg-state-open" : env.status === "offline" ? "bg-destructive" : "bg-warning")} />}
                  detail={unavailable ?? (env.isLocal ? "This computer" : sharesName(env) && env.address ? env.address : "Connected")}
                  selected={env.id === chosen?.id}
                />
              );
            })}
          </PickerGroup>
          {offline && checkpoint !== null && (
            <p className="mx-2 px-2.5 pb-2 text-xs text-subtle-foreground">
              Checkpoint from {new Date(checkpoint).toLocaleString([], { dateStyle: "short", timeStyle: "short" })}
            </p>
          )}
        </CommandList>
      </Command>
      <PickerFooter>
        <PickerAction onClick={onConnectAnother}>
          <Plus aria-hidden />
          Connect another device…
        </PickerAction>
      </PickerFooter>
    </>
  );
}

export function DeviceChip({
  environments: environmentsProp,
  value,
  locked,
  remoteName,
  onPick,
  threadId,
  working,
}: {
  /** The connected devices; omitted, the chip reads them from the store itself so the composer need not subscribe to every environment for it. */
  environments?: readonly EnvironmentState[];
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
  const storeEnvironments = useAppStore((state) => (environmentsProp === undefined ? state.environments : EMPTY_ENVIRONMENTS));
  const environments = environmentsProp ?? orderEnvironments(storeEnvironments);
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

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild disabled={continuing !== null}>
        {missing ? (
          <ComposerChip tone="strip" aria-label="Device unavailable" title="The picked device is not connected">
            <WifiOff aria-hidden className="size-3.5 shrink-0 tight:size-4" />
            <span className="max-w-36 truncate tight:sr-only">Device unavailable</span>
            <ChevronDown aria-hidden className="size-3 opacity-70 tight:hidden" />
          </ComposerChip>
        ) : (
          <ComposerChip tone="strip" aria-label={`Device: ${name!}`} title={locked ? "Continue on another device" : `Run session on ${name!}`}>
            {continuing ? <Spinner className="size-3.5 shrink-0 tight:size-4" /> :
              <DeviceIcon hostId={chosen?.id ?? value} name={name!} className="size-3.5 shrink-0 tight:size-4" />}
            <span className="max-w-36 truncate tight:sr-only">{name!}</span>
            <ChevronDown aria-hidden className="size-3 opacity-70 tight:hidden" />
          </ComposerChip>
        )}
      </PopoverTrigger>
      <PickerContent className="w-[300px]">
        <DeviceChipRows
          environments={environments}
          chosen={chosen}
          locked={locked}
          value={value}
          name={name}
          offline={offline}
          checkpoint={checkpoint}
          working={working === true}
          threadId={threadId}
          onPick={(id) => void pick(id)}
          onConnectAnother={() => {
            setOpen(false);
            runCommand("settings.devices");
          }}
        />
      </PickerContent>
    </Popover>
  );
}
