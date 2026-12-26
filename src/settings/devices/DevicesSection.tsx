import { LoadingRows } from "@/ui/loading-rows";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Link2,
  List,
  Monitor,
  MoreHorizontal,
  Network,
  Plus,
  QrCode as QrCodeIcon,
  RefreshCw,
  ShieldOff,
  Smartphone,
  TriangleAlert,
  Unplug,
  Download,
  X,
  type LucideIcon,
} from "lucide-react";
import { useMemo, useState, type ComponentProps, type FormEvent, type ReactNode } from "react";
import { toast } from "sonner";

import { CopyButton } from "@/components/CopyButton";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { ClientIcon, DeviceIcon } from "@/components/DeviceIcon";
import { useNow } from "@/hooks/useNow";
import { messageOf } from "@/lib/errors";
import { cn } from "@/lib/utils";
import { deviceNameFromUserAgent, isCompleteCode, normalizeCode, pair, pairingLink } from "@/pairing/pairing";
import { usePlatform } from "@/platform/usePlatform";
import type { ClientKind } from "@/protocol/ClientKind";
import type { Pairing } from "@/protocol/Pairing";
import { api } from "@/runtime/api";
import { connectDiscoveredPeer, connectSavedHost, disconnectHost, reconnectHost } from "@/runtime/boot";
import { machineLabel, normalizeHostUrl, readHostedPairingParams, tailnetOf, useHosts } from "@/runtime/hosts";
import { useAppStore } from "@/runtime/store";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/ui/dropdown-menu";
import { Input } from "@/ui/input";
import { Label } from "@/ui/label";
import { Spinner } from "@/ui/spinner";

import { DeviceScopeSelect, FlagRow, SettingsSection, type DeviceScope } from "../rows";
import {
  UPDATE_TONE_CLASS,
  cancelDeviceUpdate,
  checkAllFleetUpdates,
  checkDeviceUpdate,
  fleetUpdateCounts,
  installAllFleetUpdates,
  installDeviceUpdate,
  primaryDeviceAction,
  updateStatusSummary,
  useFleetUpdates,
  usePendingActions,
  type FleetDeviceUpdate,
} from "../fleetUpdates";
import { formatPairCode, momentLabel, remainingLabel, settingFlag } from "../settings.logic";
import { DevicesMap, type SelectedMapTarget } from "./DevicesMap";
import { QrCode } from "./QrCode";
import {
  saveDeviceMapCache,
  scanNetwork,
  type NetworkScanSnapshot,
  type ScannedClient,
  type ScannedHost,
} from "./deviceMap";

const RESCAN_MS = 60_000;
const EMPTY_SNAPSHOT: NetworkScanSnapshot = { scannedAt: 0, hosts: [], clients: [], peerLinks: [] };

const copyClass = "shrink-0 text-muted-foreground hover:text-foreground";

/** What one device offers: an icon, or a spinner while it runs, and a word. */
function ActionButton({ icon: Icon, busy = false, children, className, ...props }: ComponentProps<typeof Button> & {
  icon: LucideIcon;
  busy?: boolean;
}) {
  return (
    <Button type="button" size="sm" variant="secondary" className={cn("h-7 gap-1.5 px-2.5 text-xs", className)} {...props}>
      {busy ? <Spinner className="size-[13px]" /> : <Icon aria-hidden className="size-[15px]" />}
      {children}
    </Button>
  );
}

/** One device with its status and what can be done to it: a row of the list, or the card the map opens. */
function DetailCard({
  icon,
  dotClass,
  name,
  tags,
  status,
  detail,
  actions,
  row,
}: {
  icon: ReactNode;
  dotClass: string;
  name: string;
  tags: (string | false)[];
  status?: string;
  detail: ReactNode;
  actions: ReactNode;
  /** On one line, as the list shows it. */
  row: boolean;
}) {
  return (
    <div className={cn("flex gap-3", row ? "max-md:flex-col md:items-center" : "flex-col")}>
      <div className="flex min-w-0 flex-1 items-center gap-3">
        <div className="relative grid size-8 shrink-0 place-items-center rounded-md bg-background text-foreground">
          {icon}
          <span aria-hidden className={cn("absolute -right-0.5 -bottom-0.5 size-2 rounded-full ring-2 ring-card", dotClass)} />
        </div>
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="truncate text-[14px] font-medium text-foreground">{name}</span>
            {tags.map((tag) => tag && <Badge key={tag} variant="secondary" className="h-4 px-1.5 text-[12px]">{tag}</Badge>)}
            {status !== undefined && <span className="text-[12.5px] text-subtle-foreground">{status}</span>}
          </div>
          <div className="mt-0.5 text-[13px] text-muted-foreground">{detail}</div>
        </div>
      </div>
      {/* On a phone under the device, lined up with its name, so a long name or address keeps the whole width. */}
      <div className={cn("flex items-center justify-end gap-1.5 empty:hidden", row && "max-md:justify-start max-md:pl-11")}>{actions}</div>
    </div>
  );
}

const CLIENT_LABELS: Record<ClientKind, string> = { browser: "web client", mobile: "mobile", desktop: "client" };

function hostStatusText(host: ScannedHost): string {
  if (host.discovered) return host.viaHostName ? `via ${host.viaHostName}` : "not connected";
  if (host.status === "open") return "Connected";
  if (host.status === "reconnecting") return "Reconnecting…";
  if (host.status === "connecting") return "Connecting…";
  return "Offline";
}

function PairingPanel({ pairing }: { pairing: Pairing }) {
  const phoneLink = pairingLink(pairing.url, pairing.code);
  const machine = /^https?:\/\//.test(pairing.url) ? machineLabel(pairing.url) : null;

  return (
    <div className="flex flex-col gap-4 sm:flex-row sm:items-stretch">
      <div className="flex flex-col items-center gap-2 sm:w-44">
        {phoneLink ? (
          <>
            <QrCode value={phoneLink} label="Pairing QR code" className="size-44 rounded-lg" />
            <span className="flex items-center gap-1 text-[12.5px] text-muted-foreground">
              <Smartphone aria-hidden className="size-[13px]" />
              Scan with your phone
              <CopyButton value={phoneLink} label="Copy pairing link" className={copyClass} />
            </span>
          </>
        ) : (
          <div className="flex size-44 items-center rounded-lg bg-inset p-3 text-center text-[12.5px] text-muted-foreground">
            Remote access needs HTTPS to pair a phone by scanning.
          </div>
        )}
      </div>
      <div className="flex min-w-0 flex-1 flex-col justify-center gap-3">
        <div className="flex items-center justify-center gap-2 rounded-lg bg-card py-3">
          <span className="font-mono text-2xl font-semibold tracking-[0.3em] text-foreground">
            {formatPairCode(pairing.code)}
          </span>
          <CopyButton value={pairing.code} label="Copy pairing code" className={copyClass} />
        </div>
        <p className="text-[13px] leading-relaxed text-muted-foreground">
          <Monitor aria-hidden className="mr-1 inline size-[13px] align-[-2px]" />
          On another desktop, choose <span className="text-foreground">Link a desktop</span>
          {machine ? (
            <>
              {" "}and enter <code className="rounded bg-muted px-1 font-mono text-foreground">{machine}</code> with this code.
            </>
          ) : (
            " and enter this code."
          )}
        </p>
      </div>
    </div>
  );
}

interface Paired {
  hostId: string;
  hostName: string;
  pairing: Pairing;
}

/** A pairing code until it runs out, then the way to another. */
function PairingCode({ hostName, pairing, busy, onRenew }: { hostName: string; pairing: Pairing; busy: boolean; onRenew: () => void }) {
  const now = useNow(1000);
  const expired = pairing.expiresAt <= now;
  return (
    <>
      <DialogHeader>
        <DialogTitle>Pair a device with {hostName}</DialogTitle>
        <DialogDescription>
          {expired ? "This code has expired." : `The code ${remainingLabel(pairing.expiresAt, now)} and works once.`}
        </DialogDescription>
      </DialogHeader>
      {expired ? (
        <div className="flex justify-end">
          <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={onRenew} className="gap-1.5">
            {busy ? <Spinner className="size-[13px]" /> : <RefreshCw aria-hidden className="size-[14px]" />}
            New code
          </Button>
        </div>
      ) : (
        <PairingPanel pairing={pairing} />
      )}
    </>
  );
}

export function DevicesSection(scope: DeviceScope) {
  const { envs, hostId } = scope;
  const settings = useAppStore((state) => hostId && state.environments[hostId] ? state.environments[hostId].settings : state.settings);
  const [view, setView] = useState<"list" | "map">("list");
  const platformKind = usePlatform()?.kind ?? "browser";
  const isDesktop = platformKind === "desktop";
  const queryClient = useQueryClient();
  const primaryHostId = useAppStore((s) => s.primaryHostId);
  const environments = useAppStore((s) => s.environments);
  const fleetUpdates = useFleetUpdates();
  const fleetByHostId = useMemo(() => new Map(fleetUpdates.map((d) => [d.hostId, d])), [fleetUpdates]);
  const fleetCounts = useMemo(() => fleetUpdateCounts(fleetUpdates), [fleetUpdates]);
  const { isBusy, run } = usePendingActions();

  const localEnv = envs.find((e) => e.isLocal) ?? null;
  const tailnet = useMemo(
    () => envs.map((e) => tailnetOf(e.welcome?.host.address ?? e.address ?? e.url)).find(Boolean) ?? null,
    [envs],
  );
  const envSignature = envs.map((e) => `${e.id}:${e.status}:${e.peers.map((p) => p.hostId).join(",")}`).join("|");

  const networkQuery = useQuery<NetworkScanSnapshot>({
    queryKey: ["network-device-map", envSignature],
    queryFn: () => scanNetwork(useAppStore.getState().environments),
    placeholderData: keepPreviousData,
    staleTime: RESCAN_MS / 2,
    refetchInterval: RESCAN_MS,
    refetchOnWindowFocus: true,
    gcTime: 1000 * 60 * 30,
  });

  const snapshot = networkQuery.data ?? EMPTY_SNAPSHOT;
  const [selected, setSelected] = useState<SelectedMapTarget | null>(null);
  const [pendingAction, setPendingAction] = useState<
    { kind: "disconnect"; host: ScannedHost } | { kind: "revoke"; client: ScannedClient } | null
  >(null);
  const [showConnectForm, setShowConnectForm] = useState(false);
  const [pairingState, setPairingState] = useState<Paired | null>(null);
  const [remoteHost, setRemoteHost] = useState("");
  const [remoteCode, setRemoteCode] = useState("");
  const [remoteError, setRemoteError] = useState<string | null>(null);

  const selfLabel = deviceNameFromUserAgent(navigator.userAgent);

  const runFleetCheck = () => {
    void run("fleet-check", () =>
      checkAllFleetUpdates(fleetUpdates, environments, primaryHostId).then((results) => {
        const ok = Object.values(results).filter((r) => r.ok).length;
        if (ok > 0 && Object.keys(results).length === ok) toast.success(`Checked ${ok} device${ok === 1 ? "" : "s"}`);
      }),
    );
  };

  const runFleetInstall = () => {
    void run("fleet-install", () => installAllFleetUpdates(fleetUpdates, environments, primaryHostId));
  };

  const runDeviceCheck = (device: FleetDeviceUpdate) => {
    void run(`update-check:${device.hostId}`, () => checkDeviceUpdate(device));
  };

  const runDeviceInstall = (device: FleetDeviceUpdate) => {
    void run(`update-install:${device.hostId}`, () => installDeviceUpdate(device));
  };

  const runDeviceCancel = (device: FleetDeviceUpdate) => {
    void run(`update-cancel:${device.hostId}`, () => cancelDeviceUpdate(device));
  };

  const rescanNetwork = () => void queryClient.invalidateQueries({ queryKey: ["network-device-map"] });
  const closeConnectForm = () => {
    setRemoteHost("");
    setRemoteCode("");
    setShowConnectForm(false);
  };

  const handleRemoteHostChange = (value: string) => {
    const parsed = readHostedPairingParams(value);
    if (parsed) {
      setRemoteHost(parsed.host);
      if (parsed.code) setRemoteCode(parsed.code);
      return;
    }
    setRemoteHost(value);
  };

  const normalizedRemote = normalizeHostUrl(remoteHost, tailnet);
  const canConnectRemote = !isBusy("connect-remote") && normalizedRemote !== null && isCompleteCode(remoteCode);

  const connectRemote = (event: FormEvent) => {
    event.preventDefault();
    if (!canConnectRemote || normalizedRemote === null) return;
    setRemoteError(null);

    if (localEnv) {
      const link = api.linkPeer(normalizedRemote.httpBaseUrl, remoteCode, localEnv.id).then(async (summary) => {
        useHosts.getState().undismissPeer(summary.hostId);
        closeConnectForm();
        if (await connectDiscoveredPeer(summary.hostId, localEnv.id, true)) {
          toast.success(`Linked with ${summary.hostName}`);
        } else {
          toast.warning(`Linked with ${summary.hostName}`, {
            description: "Could not open a direct connection from this window yet.",
          });
        }
        rescanNetwork();
      });
      void run("connect-remote", () => link.catch((err: unknown) => setRemoteError(messageOf(err))));
      return;
    }

    void run("connect-remote", () => pair(normalizedRemote.wsUrl, remoteCode, selfLabel).then((outcome) => {
      if (!outcome.ok) return setRemoteError(outcome.message);
      useHosts.getState().addHost(outcome.host);
      connectSavedHost(outcome.host);
      closeConnectForm();
      toast.success(`Connected to ${outcome.host.name}`);
      window.setTimeout(rescanNetwork, 600);
    }));
  };

  const handleDisconnectHost = async (host: ScannedHost) => {
    let unlinkError: unknown = null;
    if (localEnv && localEnv.id !== host.id) {
      await api.unlinkPeer(host.id, localEnv.id).catch((err: unknown) => {
        unlinkError = err;
      });
    }
    await disconnectHost(host.id);
    setSelected(null);
    if (unlinkError !== null) {
      toast.warning(`Disconnected from ${host.name}`, {
        description: `Could not unlink on this desktop: ${messageOf(unlinkError)}`,
      });
    } else {
      toast.success(`Disconnected from ${host.name}`);
    }
    window.setTimeout(rescanNetwork, 300);
  };

  const handleConnectDiscovered = (host: ScannedHost) => {
    const viaHostId = host.viaHostId ?? localEnv?.id ?? primaryHostId;
    if (!viaHostId) return;
    useHosts.getState().undismissPeer(host.id);
    void run(`peer:${host.id}`, () => connectDiscoveredPeer(host.id, viaHostId).then((ok) => {
      if (!ok) return;
      toast.success(`Connected to ${host.name}`);
      window.setTimeout(rescanNetwork, 500);
    }));
  };

  const startPairing = (hostId: string, hostName: string) =>
    void run(`pair:${hostId}`, () => api
      .pairDevice(hostId)
      .then((pairing) => setPairingState({ hostId, hostName, pairing }))
      .catch((err: unknown) => toast.error("Cannot start a pairing", { description: messageOf(err) })));

  const handleRevokeClient = (client: ScannedClient) => {
    // On every host this window reaches; the others keep theirs until it reaches them too.
    const revocable = client.pairings.filter((p) => p.canRevoke);
    const kept = client.pairings.filter((p) => !p.canRevoke);
    void run(`revoke:${client.key}`, () => Promise.allSettled(revocable.map((p) => api.revokeDevice(p.deviceId, p.hostId)))
      .then((results) => {
        const failed = results.flatMap((result, i) => (result.status === "rejected" ? [revocable[i]!] : []));
        if (failed.length === revocable.length) throw (results[0] as PromiseRejectedResult).reason;
        // What is left is still paired: the hosts this window does not reach, and any that refused.
        const left = [...kept, ...failed];
        const rest = left.length === 0 ? [] : [{ ...client, hostId: left[0]!.hostId, hostName: left[0]!.hostName, pairings: left }];
        const next: NetworkScanSnapshot = {
          ...snapshot,
          scannedAt: Date.now(),
          clients: snapshot.clients.flatMap((c) => (c.key === client.key ? rest : [c])),
        };
        saveDeviceMapCache(next);
        queryClient.setQueryData(["network-device-map", envSignature], next);
        setSelected(null);
        if (left.length) toast.warning(`${client.name} is still paired with ${left.map((pair) => pair.hostName).join(", ")}`);
        else toast.success(`Revoked ${client.name}`);
        rescanNetwork();
      })
      .catch((err: unknown) => toast.error(`Cannot revoke ${client.name}`, { description: messageOf(err) })));
  };

  const showSelf = !isDesktop && !snapshot.clients.some((c) => c.current);
  const connectedHostsCount = snapshot.hosts.filter((h) => h.connected && h.status === "open").length;
  const defaultPairHost = hostId ? envs.find((e) => e.id === hostId) : localEnv ?? envs.find((e) => e.status === "open");

  const hostCard = (host: ScannedHost, row: boolean) => {
    const paired = snapshot.clients.filter((c) => c.pairings.some((p) => p.hostId === host.id)).length;
    const connecting = host.status === "connecting";
    const fleetDevice = fleetByHostId.get(host.id);
    const updateSummary = fleetDevice ? updateStatusSummary(fleetDevice.update, fleetDevice.reachable) : null;
    const version = fleetDevice?.update.version || null;
    const primaryAction = fleetDevice ? primaryDeviceAction(fleetDevice) : null;
    const isOpen = host.connected && host.status === "open";

    // One contextual primary action: connection state first, then the single mutually-exclusive update action.
    let primaryButton: ReactNode = null;
    if (host.connected && host.status !== "open") {
      primaryButton = (
        <ActionButton icon={RefreshCw} busy={connecting} disabled={connecting}
          onClick={() => {
            reconnectHost(host.id);
            window.setTimeout(rescanNetwork, 500);
          }}>
          Reconnect
        </ActionButton>
      );
    } else if (!host.connected) {
      primaryButton = (
        <ActionButton icon={Plus} busy={isBusy(`peer:${host.id}`)} disabled={isBusy(`peer:${host.id}`) || !host.reachable}
          onClick={() => handleConnectDiscovered(host)}>
          Connect
        </ActionButton>
      );
    } else if (fleetDevice) {
      if (primaryAction === "install" || primaryAction === "retry") {
        primaryButton = (
          <ActionButton
            icon={primaryAction === "retry" ? RefreshCw : Download}
            busy={isBusy(`update-install:${host.id}`)}
            disabled={isBusy(`update-install:${host.id}`)}
            onClick={() => runDeviceInstall(fleetDevice)}
          >
            {primaryAction === "retry" ? "Retry" : "Update"}
          </ActionButton>
        );
      } else if (primaryAction === "cancel") {
        primaryButton = (
          <ActionButton
            icon={X}
            busy={isBusy(`update-cancel:${host.id}`)}
            disabled={isBusy(`update-cancel:${host.id}`)}
            onClick={() => runDeviceCancel(fleetDevice)}
          >
            Cancel
          </ActionButton>
        );
      } else if (primaryAction === "check") {
        primaryButton = (
          <ActionButton
            icon={RefreshCw}
            busy={isBusy(`update-check:${host.id}`)}
            disabled={isBusy(`update-check:${host.id}`)}
            onClick={() => runDeviceCheck(fleetDevice)}
          >
            Check
          </ActionButton>
        );
      } else if (fleetDevice.update.status === "checking" || fleetDevice.update.status === "installing") {
        primaryButton = <Spinner className="size-[15px] text-muted-foreground" />;
      }
    }

    // Overflow menu: pairing, manual recheck, and disconnect live here so the row stays clean.
    const hostEnv = envs.find((e) => e.id === host.id);
    const canPair = isOpen && settingFlag(hostEnv?.settings ?? null, "tailscale_serve", true);
    const showOverflowCheck =
      fleetDevice?.update.canUpdate === true &&
      fleetDevice.update.status !== "checking" &&
      fleetDevice.update.status !== "installing" &&
      fleetDevice.update.status !== "waitingForIdle";
    const showDisconnect = host.connected && !host.isLocal;
    const hasOverflow = canPair || showOverflowCheck || showDisconnect;

    const overflowMenu = hasOverflow ? (
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-muted-foreground" aria-label={`Actions for ${host.name}`}>
            <MoreHorizontal className="size-[15px]" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {canPair && (
            <DropdownMenuItem
              disabled={isBusy(`pair:${host.id}`)}
              onClick={() => {
                setSelected(null);
                startPairing(host.id, host.name);
              }}
            >
              <QrCodeIcon className="size-[14px]" />
              Pair a device
            </DropdownMenuItem>
          )}
          {showOverflowCheck && fleetDevice && (
            <DropdownMenuItem
              disabled={isBusy(`update-check:${host.id}`)}
              onClick={() => runDeviceCheck(fleetDevice)}
            >
              <RefreshCw className="size-[14px]" />
              Check for updates
            </DropdownMenuItem>
          )}
          {showDisconnect && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                variant="destructive"
                onClick={() => setPendingAction({ kind: "disconnect", host })}
              >
                <Unplug className="size-[14px]" />
                Disconnect
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    ) : null;

    return (
      <DetailCard
        row={row}
        icon={<DeviceIcon hostId={host.id} name={host.name} className="size-[17px]" />}
        dotClass={
          host.status === "open" ? "bg-state-open" : connecting || host.status === "reconnecting" ? "bg-warning" : "bg-muted-foreground/50"
        }
        name={host.name}
        tags={[host.isLocal && "this computer", version ? `v${version}` : false]}
        status={hostStatusText(host)}
        detail={
          <span className="flex flex-col gap-0.5">
            <span className="flex flex-wrap items-center gap-1.5">
              {host.address && (
                <span className="flex min-w-0 max-w-full items-center gap-1.5">
                  <code className="truncate font-mono text-[12.5px]">{host.address}</code>
                  <CopyButton value={host.address} label="Copy address" className={cn(copyClass, "max-md:-my-2")} />
                </span>
              )}
              {paired > 0 && <span className="text-subtle-foreground">{paired} paired</span>}
            </span>
            {updateSummary && updateSummary.label && (
              <span className={cn("text-[12.5px]", UPDATE_TONE_CLASS[updateSummary.tone])}>
                {updateSummary.label}
              </span>
            )}
          </span>
        }
        actions={
          <>
            {primaryButton}
            {overflowMenu}
          </>
        }
      />
    );
  };

  const clientCard = (client: ScannedClient, row: boolean) => {
    const label = CLIENT_LABELS[client.kind];
    const revoking = isBusy(`revoke:${client.key}`);
    return (
      <DetailCard
        row={row}
        icon={<ClientIcon kind={client.kind} className="size-[17px]" />}
        dotClass={client.online ? "bg-state-open" : "bg-muted-foreground/40"}
        name={client.name}
        tags={[label, client.current && "this client"]}
        status={client.online ? "Online" : "Offline"}
        detail={
          <>
            Paired on <span className="font-medium text-foreground">{client.pairings.map((p) => p.hostName).join(", ")}</span> · Paired{" "}
            {momentLabel(client.pairedAt)}
            {client.lastSeenAt !== null && ` · last seen ${momentLabel(client.lastSeenAt)}`}
          </>
        }
        actions={
          client.current ? null : client.pairings.some((p) => p.canRevoke) ? (
            <ActionButton icon={ShieldOff} variant="ghost" busy={revoking} disabled={revoking} onClick={() => setPendingAction({ kind: "revoke", client })}
              className="text-destructive hover:bg-destructive/10 hover:text-destructive">
              Revoke
            </ActionButton>
          ) : (
            <span className="text-[12.5px] text-subtle-foreground">Connect to {client.hostName} to revoke</span>
          )
        }
      />
    );
  };

  const selfCard = (row: boolean) => (
    <DetailCard
      row={row}
      icon={<ClientIcon kind={platformKind} className="size-[17px]" />}
      dotClass="bg-state-open"
      name={selfLabel}
      tags={["this browser"]}
      detail={`Connected to ${connectedHostsCount} ${connectedHostsCount === 1 ? "desktop" : "desktops"}`}
      actions={row ? null : (
        <ActionButton icon={Link2} className="gap-1"
          onClick={() => {
            setSelected(null);
            setShowConnectForm(true);
          }}>
          Link a desktop
        </ActionButton>
      )}
    />
  );

  /** The card of the badge picked on the map; none once a scan no longer lists it. */
  const selectedCard = () => {
    if (selected?.kind === "self") return selfCard(false);
    const host = selected?.kind === "host" && snapshot.hosts.find((h) => h.id === selected.hostId);
    const client = selected?.kind === "client" && snapshot.clients.find((c) => c.key === selected.clientKey);
    return host ? hostCard(host, false) : client ? clientCard(client, false) : null;
  };

  return (
    <div className="mx-4 mt-1 flex min-h-0 md:mx-6 flex-1 flex-col gap-2.5">
      <FlagRow
        settings={settings}
        path="tailscale_serve"
        hostId={hostId}
        label="Remote access"
        description="Let other devices connect over Tailscale. Restart m4code on that computer after changing this setting."
        beside={<DeviceScopeSelect {...scope} ariaLabel="Device for remote access" />}
      />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div role="group" aria-label="View" className="flex rounded-md bg-inset p-0.5">
          {([["list", List, "List"], ["map", Network, "Map"]] as const).map(([value, Icon, name]) => (
            <button key={value} type="button" aria-pressed={view === value} onClick={() => setView(value)}
              className={cn(
                "flex h-7 items-center gap-1.5 rounded-[5px] px-2.5 text-[13px] outline-none transition-colors focus-visible:ring-1 focus-visible:ring-ring",
                view === value ? "bg-secondary font-medium text-foreground" : "text-muted-foreground hover:text-foreground",
              )}>
              <Icon aria-hidden className="size-[14px]" />
              {name}
            </button>
          ))}
        </div>

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" size="sm" variant="secondary" className="h-7 gap-1.5 px-2.5 text-xs">
              <Plus className="size-[15px]" />
              Add
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {defaultPairHost && (
              <DropdownMenuItem
                disabled={isBusy(`pair:${defaultPairHost.id}`)}
                onClick={() => startPairing(defaultPairHost.id, defaultPairHost.name)}
              >
                <QrCodeIcon className="size-[14px]" />
                Pair a device ({defaultPairHost.name})
              </DropdownMenuItem>
            )}
            <DropdownMenuItem onClick={() => setShowConnectForm(true)}>
              <Link2 className="size-[14px]" />
              Link a desktop
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      <Dialog
        open={showConnectForm}
        onOpenChange={(open) => {
          setShowConnectForm(open);
          if (!open) setRemoteError(null);
        }}
      >
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Link a desktop</DialogTitle>
            <DialogDescription>
              On the other desktop, open Settings → Devices → Pair a device. Enter its name and the code it shows.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={connectRemote} className="flex flex-col gap-3">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="link-host">Machine name</Label>
              <Input
                id="link-host"
                value={remoteHost}
                onChange={(e) => handleRemoteHostChange(e.target.value)}
                placeholder={tailnet ? "buzzard" : "buzzard.your-tailnet.ts.net"}
                autoCapitalize="none"
                autoCorrect="off"
                autoFocus
                spellCheck={false}
              />
              <p className="min-h-4 truncate text-[12.5px] text-subtle-foreground">
                {normalizedRemote ? (
                  <>Connects to <span className="font-mono">{machineLabel(normalizedRemote.displayHost)}</span></>
                ) : remoteHost.trim() ? (
                  tailnet ? "Use the computer’s name." : "Use its full .ts.net name or its 100.x address."
                ) : (
                  "Enter the computer’s name."
                )}
              </p>
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="link-code">Pairing code</Label>
              <Input
                id="link-code"
                value={remoteCode}
                onChange={(e) => setRemoteCode(normalizeCode(e.target.value))}
                placeholder="000000"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                className="h-10 text-center font-mono text-lg tracking-[0.35em]"
              />
            </div>
            <Button type="submit" disabled={!canConnectRemote} className="gap-1.5">
              {isBusy("connect-remote") ? <Spinner className="size-[15px]" /> : <Link2 className="size-[15px]" />}
              Link
            </Button>
            {remoteError && (
              <p role="alert" className="flex items-start gap-1.5 text-xs text-destructive">
                <TriangleAlert aria-hidden className="mt-0.5 size-[15px] shrink-0" />
                <span>{remoteError}</span>
              </p>
            )}
          </form>
        </DialogContent>
      </Dialog>

      {pendingAction?.kind === "disconnect" && (
        <ConfirmDialog
          size="sm"
          title={`Disconnect ${pendingAction.host.name}?`}
          action="Disconnect"
          variant="destructive"
          onConfirm={() => {
            const target = pendingAction.host;
            setPendingAction(null);
            void run(`disconnect:${target.id}`, () => handleDisconnectHost(target));
          }}
          onCancel={() => setPendingAction(null)}
        >
          This unlinks {pendingAction.host.name} from this device. You can pair it again later with a new code.
        </ConfirmDialog>
      )}
      {pendingAction?.kind === "revoke" && (
        <ConfirmDialog
          size="sm"
          title={`Revoke ${pendingAction.client.name}?`}
          action="Revoke"
          variant="destructive"
          onConfirm={() => {
            const target = pendingAction.client;
            setPendingAction(null);
            handleRevokeClient(target);
          }}
          onCancel={() => setPendingAction(null)}
        >
          This revokes access for {pendingAction.client.name} on reachable hosts and signs it out.
        </ConfirmDialog>
      )}
      <Dialog open={pairingState !== null} onOpenChange={(open) => !open && setPairingState(null)}>
        <DialogContent className="sm:max-w-md">
          {pairingState && (
            <PairingCode
              key={pairingState.pairing.code}
              hostName={pairingState.hostName}
              pairing={pairingState.pairing}
              busy={isBusy(`pair:${pairingState.hostId}`)}
              onRenew={() => startPairing(pairingState.hostId, pairingState.hostName)}
            />
          )}
        </DialogContent>
      </Dialog>

      {networkQuery.isPending ? (
        <LoadingRows label="Checking devices…" rows={5} />
      ) : networkQuery.isError && !networkQuery.data ? (
        <Button type="button" variant="secondary" onClick={rescanNetwork}>Retry device scan</Button>
      ) : view === "map" ? (
        <>
          <DevicesMap
            snapshot={snapshot}
            platformKind={platformKind}
            selfLabel={selfLabel}
            selected={selected}
            onSelect={setSelected}
            details={selectedCard()}
          />
          <p className="text-[13px] text-subtle-foreground">
            Click a device to see its details, pair, connect or revoke access.
          </p>
        </>
      ) : (
        <div className="-mx-4 md:-mx-6">
          <SettingsSection
            title="Computers"
            footnote="Each one runs its own agents and sessions."
            action={
              <>
                {fleetCounts.checkableCount >= 2 && (
                  <ActionButton
                    icon={RefreshCw}
                    busy={isBusy("fleet-check")}
                    disabled={isBusy("fleet-check")}
                    onClick={runFleetCheck}
                  >
                    Check all
                  </ActionButton>
                )}
                {fleetCounts.readyCount >= 2 && (
                  <ActionButton
                    icon={Download}
                    busy={isBusy("fleet-install")}
                    disabled={isBusy("fleet-install")}
                    onClick={runFleetInstall}
                  >
                    Update all ({fleetCounts.readyCount})
                  </ActionButton>
                )}
              </>
            }
          >
            {snapshot.hosts.map((host) => <div key={host.id} className="px-4 py-3">{hostCard(host, true)}</div>)}
          </SettingsSection>
          <SettingsSection title="Phones and browsers" footnote="Paired with a code. Revoking one signs it out at once.">
            {showSelf && <div className="px-4 py-3">{selfCard(true)}</div>}
            {snapshot.clients.map((client) => <div key={client.key} className="px-4 py-3">{clientCard(client, true)}</div>)}
            {!showSelf && snapshot.clients.length === 0 && <p className="px-4 py-3 text-[13px] text-muted-foreground">None yet. Pair a phone to follow your sessions away from the desk.</p>}
          </SettingsSection>
        </div>
      )}
    </div>
  );
}
