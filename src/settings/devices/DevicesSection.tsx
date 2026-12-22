import { LoadingRows } from "@/ui/loading-rows";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Check,
  Copy,
  Globe,
  Link2,
  List,
  Monitor,
  Network,
  Plus,
  QrCode as QrCodeIcon,
  RefreshCw,
  ShieldOff,
  Smartphone,
  TriangleAlert,
  Unplug,
} from "lucide-react";
import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from "react";
import { toast } from "sonner";

import { DeviceIcon } from "@/components/DeviceIcon";
import { messageOf } from "@/lib/errors";
import { cn } from "@/lib/utils";
import { deviceNameFromUserAgent, isCompleteCode, normalizeCode, pair, pairingLink } from "@/pairing/pairing";
import { usePlatform } from "@/platform/usePlatform";
import type { Pairing } from "@/protocol/Pairing";
import { api } from "@/runtime/api";
import { connectDiscoveredPeer, connectSavedHost, disconnectHost, reconnectHost } from "@/runtime/boot";
import { machineLabel, normalizeHostUrl, readHostedPairingParams, savedHostToken, tailnetOf, useHosts } from "@/runtime/hosts";
import { useAppStore } from "@/runtime/store";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/ui/dialog";
import { Input } from "@/ui/input";
import { Label } from "@/ui/label";
import { Spinner } from "@/ui/spinner";

import { Switch } from "@/ui/switch";
import { DeviceScopeSelect, SettingRow, SettingsSection, type SettingsEnv } from "../rows";
import { settingFlag } from "../settings.logic";
import { writeSetting } from "../writer";
import { formatPairCode, momentLabel, remainingLabel } from "../settings.logic";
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

function CopyButton({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      type="button"
      size="icon-xs"
      variant="ghost"
      aria-label={label}
      title={label}
      onClick={() => {
        void navigator.clipboard.writeText(value).then(
          () => {
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1500);
          },
          () => toast.error("Cannot copy to clipboard"),
        );
      }}
      className="size-6 shrink-0 text-muted-foreground hover:text-foreground"
    >
      {copied ? <Check aria-hidden className="size-[15px] text-state-open" /> : <Copy aria-hidden className="size-[15px]" />}
    </Button>
  );
}

function DetailCard({
  icon,
  dotClass,
  body,
  actions,
  row = false,
}: {
  icon: ReactNode;
  dotClass: string;
  body: ReactNode;
  actions: ReactNode;
  /** On one line, as the list shows it. */
  row?: boolean;
}) {
  return (
    <div className={cn("flex gap-3", row ? "flex-wrap items-center" : "flex-col")}>
      <div className="flex min-w-0 flex-1 items-center gap-3">
        <div className="relative grid size-8 shrink-0 place-items-center rounded-md bg-background text-foreground">
          {icon}
          <span aria-hidden className={cn("absolute -right-0.5 -bottom-0.5 size-2 rounded-full ring-2 ring-card", dotClass)} />
        </div>
        <div className="min-w-0">{body}</div>
      </div>
      <div className="flex items-center justify-end gap-1.5">{actions}</div>
    </div>
  );
}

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
              <CopyButton value={phoneLink} label="Copy pairing link" />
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
          <CopyButton value={pairing.code} label="Copy pairing code" />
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

export function DevicesSection({ envs = [], hostId, onPickHost }: {
  envs?: SettingsEnv[];
  hostId?: string | null;
  onPickHost?: (id: string) => void;
} = {}) {
  const settings = useAppStore((state) => hostId && state.environments[hostId] ? state.environments[hostId].settings : state.settings);
  const remote = settingFlag(settings, "tailscale_serve", true);
  const [view, setView] = useState<"list" | "map">("list");
  const isDesktop = usePlatform()?.kind === "desktop";
  const queryClient = useQueryClient();
  const environments = useAppStore((s) => s.environments);
  const primaryHostId = useAppStore((s) => s.primaryHostId);

  const orderedEnvs = useMemo(
    () => Object.values(environments).sort((a, b) => Number(b.isLocal) - Number(a.isLocal) || a.name.localeCompare(b.name)),
    [environments],
  );
  const localEnv = orderedEnvs.find((e) => e.isLocal) ?? null;
  const tailnet = useMemo(
    () => orderedEnvs.map((e) => tailnetOf(e.welcome?.host.address ?? e.address ?? e.url)).find(Boolean) ?? null,
    [orderedEnvs],
  );
  const envSignature = useMemo(
    () =>
      orderedEnvs
        .map((e) => `${e.id}:${e.status}:${e.peers.map((p) => p.hostId).join(",")}`)
        .join("|"),
    [orderedEnvs],
  );

  const networkQuery = useQuery<NetworkScanSnapshot>({
    queryKey: ["network-device-map", envSignature],
    queryFn: () => scanNetwork(useAppStore.getState().environments, { forceSync: true }),
    staleTime: RESCAN_MS / 2,
    refetchInterval: RESCAN_MS,
    refetchOnWindowFocus: true,
    gcTime: 1000 * 60 * 30,
  });

  const snapshot = networkQuery.data ?? EMPTY_SNAPSHOT;
  const [selected, setSelected] = useState<SelectedMapTarget | null>(null);
  const [showConnectForm, setShowConnectForm] = useState(false);
  const [pairingState, setPairingState] = useState<{ hostId: string; hostName: string; pairing: Pairing } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [remoteHost, setRemoteHost] = useState("");
  const [remoteCode, setRemoteCode] = useState("");
  const [remoteError, setRemoteError] = useState<string | null>(null);

  const pairingActive = pairingState !== null;
  useEffect(() => {
    if (!pairingActive) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [pairingActive]);

  const selfLabel = useMemo(
    () => (typeof navigator === "undefined" ? "This browser" : deviceNameFromUserAgent(navigator.userAgent) || "This browser"),
    [],
  );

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
  const canConnectRemote = busy !== "connect-remote" && normalizedRemote !== null && isCompleteCode(remoteCode);

  const connectRemote = (event: FormEvent) => {
    event.preventDefault();
    if (!canConnectRemote || normalizedRemote === null) return;
    setBusy("connect-remote");
    setRemoteError(null);

    if (localEnv) {
      void api
        .linkPeer(normalizedRemote.httpBaseUrl, remoteCode, localEnv.id)
        .then(async (summary) => {
          useHosts.getState().undismissPeer(summary.hostId);
          closeConnectForm();
          const connected = await connectDiscoveredPeer(summary.hostId, localEnv.id, true);
          if (connected) {
            toast.success(`Linked with ${summary.hostName}`);
          } else {
            toast.warning(`Linked with ${summary.hostName}`, {
              description: "Could not open a direct connection from this window yet.",
            });
          }
          rescanNetwork();
        })
        .catch((err: unknown) => setRemoteError(messageOf(err)))
        .finally(() => setBusy(null));
      return;
    }

    void pair(normalizedRemote.wsUrl, remoteCode, deviceNameFromUserAgent(navigator.userAgent), savedHostToken(normalizedRemote.wsUrl))
      .then((outcome) => {
        if (!outcome.ok) return setRemoteError(outcome.message);
        const saved = {
          id: outcome.environmentId ?? normalizedRemote.wsUrl,
          name: outcome.hostName ?? machineLabel(normalizedRemote.displayHost),
          url: normalizedRemote.wsUrl,
          token: outcome.token,
        };
        useHosts.getState().addHost(saved);
        connectSavedHost(saved);
        closeConnectForm();
        toast.success(`Connected to ${saved.name}`);
        window.setTimeout(rescanNetwork, 600);
      })
      .finally(() => setBusy(null));
  };

  const handleDisconnectHost = (host: ScannedHost) => {
    setBusy(`disconnect:${host.id}`);
    let unlinkError: unknown = null;
    const unlink =
      localEnv && localEnv.id !== host.id
        ? api.unlinkPeer(host.id, localEnv.id).catch((err: unknown) => {
            unlinkError = err;
          })
        : Promise.resolve();
    void unlink
      .then(() => disconnectHost(host.id))
      .then(() => {
        setSelected(null);
        if (unlinkError !== null) {
          toast.warning(`Disconnected from ${host.name}`, {
            description: `Could not unlink on this desktop: ${messageOf(unlinkError)}`,
          });
        } else {
          toast.success(`Disconnected from ${host.name}`);
        }
        window.setTimeout(rescanNetwork, 300);
      })
      .finally(() => setBusy(null));
  };

  const handleConnectDiscovered = (host: ScannedHost) => {
    const viaHostId = host.viaHostId ?? localEnv?.id ?? primaryHostId;
    if (!viaHostId) return;
    setBusy(`peer:${host.id}`);
    useHosts.getState().undismissPeer(host.id);
    void connectDiscoveredPeer(host.id, viaHostId)
      .then((ok) => {
        if (ok) {
          toast.success(`Connected to ${host.name}`);
          window.setTimeout(rescanNetwork, 500);
        }
      })
      .finally(() => setBusy(null));
  };

  const startPairing = (hostId: string, hostName: string) => {
    setBusy(`pair:${hostId}`);
    void api
      .pairDevice(hostId)
      .then((pairing) => {
        setPairingState({ hostId, hostName, pairing });
        setNow(Date.now());
      })
      .catch((err: unknown) => toast.error("Cannot start a pairing", { description: messageOf(err) }))
      .finally(() => setBusy(null));
  };

  const handleRevokeClient = (client: ScannedClient) => {
    setBusy(`revoke:${client.key}`);
    // On every host this window reaches; the others keep theirs until it reaches them too.
    const revocable = client.pairings.filter((p) => p.canRevoke);
    const kept = client.pairings.filter((p) => !p.canRevoke);
    void Promise.allSettled(revocable.map((p) => api.revokeDevice(p.deviceId, p.hostId)))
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
      .catch((err: unknown) => toast.error(`Cannot revoke ${client.name}`, { description: messageOf(err) }))
      .finally(() => setBusy(null));
  };

  const clientCount = snapshot.clients.length + Number(!isDesktop && !snapshot.clients.some((c) => c.current));
  const desktopCount = snapshot.hosts.length;
  const connectedHostsCount = snapshot.hosts.filter((h) => h.connected && h.status === "open").length;
  const defaultPairHost = hostId ? environments[hostId] : localEnv ?? orderedEnvs.find((e) => e.status === "open");
  const canPair = (id: string) => environments[id]?.status === "open" && settingFlag(environments[id]?.settings ?? null, "tailscale_serve", true);
  const pairingExpired = pairingState !== null && pairingState.pairing.expiresAt <= now;

  /** One device with its status and what can be done to it: a row of the list, or the card the map opens. */
  const cardFor = (target: SelectedMapTarget | null, row: boolean) => {
    const selectedHost = target?.kind === "host" ? snapshot.hosts.find((h) => h.id === target.hostId) ?? null : null;
    const selectedClient = target?.kind === "client" ? snapshot.clients.find((c) => c.key === target.clientKey) ?? null : null;
    const paired = snapshot.clients.filter((c) => c.pairings.some((p) => p.hostId === selectedHost?.id)).length;
    return selectedHost ? (
    <DetailCard
      row={row}
      icon={<DeviceIcon name={selectedHost.name} isLocal={selectedHost.isLocal} className="size-[17px]" />}
      dotClass={
        selectedHost.status === "open"
          ? "bg-state-open"
          : selectedHost.status === "connecting" || selectedHost.status === "reconnecting"
            ? "bg-warning"
            : "bg-muted-foreground/50"
      }
      body={
        <>
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="truncate text-[14px] font-medium text-foreground">{selectedHost.name}</span>
            {selectedHost.isLocal && <Badge variant="secondary" className="h-4 px-1.5 text-[12px]">this computer</Badge>}
            <span className="text-[12.5px] text-subtle-foreground">{hostStatusText(selectedHost)}</span>
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[13px] text-muted-foreground">
            {selectedHost.address && (
              <>
                <code className="truncate font-mono text-[12.5px]">{selectedHost.address}</code>
                <CopyButton value={selectedHost.address} label="Copy address" />
              </>
            )}
            {paired > 0 && <span className="text-subtle-foreground">{paired} paired</span>}
          </div>
        </>
      }
      actions={
        <>
          {selectedHost.connected && selectedHost.status === "open" ? row && desktopCount === 1 ? null : (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={!canPair(selectedHost.id) || busy === `pair:${selectedHost.id}`}
              onClick={() => {
                setSelected(null);
                startPairing(selectedHost.id, selectedHost.name);
              }}
              className="h-7 gap-1.5 px-2.5 text-xs"
            >
              {busy === `pair:${selectedHost.id}` ? <Spinner className="size-[13px]" /> : <QrCodeIcon className="size-[15px]" />}
              Pair a device
            </Button>
          ) : selectedHost.connected ? (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={selectedHost.status === "connecting"}
              onClick={() => {
                reconnectHost(selectedHost.id);
                window.setTimeout(rescanNetwork, 500);
              }}
              className="h-7 gap-1.5 px-2.5 text-xs"
            >
              {selectedHost.status === "connecting" ? <Spinner className="size-[13px]" /> : <RefreshCw aria-hidden className="size-[14px]" />}
              Reconnect
            </Button>
          ) : (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={busy === `peer:${selectedHost.id}` || !selectedHost.reachable}
              onClick={() => handleConnectDiscovered(selectedHost)}
              className="h-7 gap-1.5 px-2.5 text-xs"
            >
              {busy === `peer:${selectedHost.id}` ? <Spinner className="size-[13px]" /> : <Plus className="size-[15px]" />}
              Connect
            </Button>
          )}
          {selectedHost.connected && !selectedHost.isLocal && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={busy === `disconnect:${selectedHost.id}`}
              onClick={() => handleDisconnectHost(selectedHost)}
              className="h-7 gap-1 px-2 text-xs text-muted-foreground hover:text-destructive"
            >
              <Unplug aria-hidden className="size-[15px]" />
              Disconnect
            </Button>
          )}
        </>
      }
    />
  ) : selectedClient ? (
    <DetailCard
      row={row}
      icon={
        selectedClient.kind === "browser" ? (
          <Globe aria-hidden className="size-[17px]" />
        ) : selectedClient.kind === "mobile" ? (
          <Smartphone aria-hidden className="size-[17px]" />
        ) : (
          <Monitor aria-hidden className="size-[17px]" />
        )
      }
      dotClass={selectedClient.online ? "bg-state-open" : "bg-muted-foreground/40"}
      body={
        <>
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="truncate text-[14px] font-medium text-foreground">{selectedClient.name}</span>
            <Badge variant="secondary" className="h-4 px-1.5 text-[12px]">
              {selectedClient.kind === "browser" ? "web client" : selectedClient.kind === "mobile" ? "mobile" : "client"}
            </Badge>
            {selectedClient.current && <Badge variant="secondary" className="h-4 px-1.5 text-[12px]">this client</Badge>}
            <span className="text-[12.5px] text-subtle-foreground">{selectedClient.online ? "Online" : "Offline"}</span>
          </div>
          <p className="mt-0.5 text-[13px] text-muted-foreground">
            Paired on <span className="font-medium text-foreground">{selectedClient.pairings.map((p) => p.hostName).join(", ")}</span> · Paired{" "}
            {momentLabel(selectedClient.pairedAt)}
            {selectedClient.lastSeenAt !== null && ` · last seen ${momentLabel(selectedClient.lastSeenAt)}`}
          </p>
        </>
      }
      actions={
        selectedClient.current ? null : selectedClient.pairings.some((p) => p.canRevoke) ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={busy === `revoke:${selectedClient.key}`}
            onClick={() => handleRevokeClient(selectedClient)}
            className="h-7 gap-1.5 px-2.5 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive"
          >
            {busy === `revoke:${selectedClient.key}` ? <Spinner className="size-[13px]" /> : <ShieldOff aria-hidden className="size-[15px]" />}
            Revoke
          </Button>
        ) : (
          <span className="text-[12.5px] text-subtle-foreground">Connect to {selectedClient.hostName} to revoke</span>
        )
      }
    />
  ) : target?.kind === "self" ? (
    <DetailCard
      row={row}
      icon={<Globe aria-hidden className="size-[17px]" />}
      dotClass="bg-state-open"
      body={
        <>
          <div className="flex items-center gap-1.5">
            <span className="truncate text-[14px] font-medium text-foreground">{selfLabel}</span>
            <Badge variant="secondary" className="h-4 px-1.5 text-[12px]">this browser</Badge>
          </div>
          <p className="mt-0.5 text-[13px] text-muted-foreground">
            Connected to {connectedHostsCount} {connectedHostsCount === 1 ? "desktop" : "desktops"}
          </p>
        </>
      }
      actions={row ? null : (
        <Button
          type="button"
          size="sm"
          variant="secondary"
          onClick={() => {
            setSelected(null);
            setShowConnectForm(true);
          }}
          className="h-7 gap-1 px-2.5 text-xs"
        >
          <Link2 aria-hidden className="size-[15px]" />
          Link a desktop
        </Button>
      )}
    />
  ) : null;
  };

  const rows: { key: string; target: SelectedMapTarget }[] = [
    ...snapshot.hosts.map((host) => ({ key: `host:${host.id}`, target: { kind: "host" as const, hostId: host.id } })),
    ...(isDesktop || snapshot.clients.some((c) => c.current) ? [] : [{ key: "self", target: { kind: "self" as const } }]),
    ...snapshot.clients.map((client) => ({ key: `client:${client.key}`, target: { kind: "client" as const, clientKey: client.key } })),
  ];

  return (
    <div className="mx-4 mt-1 flex min-h-0 md:mx-6 flex-1 flex-col gap-2.5">
      <SettingRow
        label="Remote access"
        description="Let other devices connect over Tailscale. Restart m4code on that computer after changing this setting."
        onReset={!remote ? () => writeSetting("tailscale_serve", true, hostId) : undefined}
        control={
          <>
            {envs.length > 1 && hostId && onPickHost && (
              <DeviceScopeSelect envs={envs} hostId={hostId} onPickHost={onPickHost} ariaLabel="Device for remote access" compact className="w-[152px]" />
            )}
            <Switch aria-label="Remote access" checked={remote} onCheckedChange={(next) => writeSetting("tailscale_serve", next, hostId)} />
          </>
        }
      />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div role="group" aria-label="View" className="flex rounded-md bg-inset p-0.5">
          {([["list", List, "List"], ["map", Network, "Map"]] as const).map(([value, Icon, name]) => (
            <button key={value} type="button" data-touch="off" aria-pressed={view === value} onClick={() => setView(value)}
              className={cn(
                "flex h-7 items-center gap-1.5 rounded-[5px] px-2.5 text-[13px] outline-none transition-colors focus-visible:ring-1 focus-visible:ring-ring",
                view === value ? "bg-secondary font-medium text-foreground" : "text-muted-foreground hover:text-foreground",
              )}>
              <Icon aria-hidden className="size-[14px]" />
              {name}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-1.5">
          {defaultPairHost && (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={!canPair(defaultPairHost.id) || busy === `pair:${defaultPairHost.id}`}
              onClick={() => startPairing(defaultPairHost.id, defaultPairHost.name)}
              className="h-7 gap-1.5 px-2.5 text-xs"
            >
              {busy === `pair:${defaultPairHost.id}` ? <Spinner className="size-[13px]" /> : <QrCodeIcon className="size-[15px]" />}
              Pair a device
            </Button>
          )}
          <Button type="button" size="sm" variant="secondary" onClick={() => setShowConnectForm(true)} className="h-7 gap-1.5 px-2.5 text-xs">
            <Link2 aria-hidden className="size-[15px]" />
            Link a desktop
          </Button>
        </div>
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
              {busy === "connect-remote" ? <Spinner className="size-[15px]" /> : <Link2 className="size-[15px]" />}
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

      <Dialog open={pairingState !== null} onOpenChange={(open) => !open && setPairingState(null)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Pair a device with {pairingState?.hostName}</DialogTitle>
            <DialogDescription>
              {pairingState &&
                (pairingExpired
                  ? "This code has expired."
                  : `The code ${remainingLabel(pairingState.pairing.expiresAt, now)} and works once.`)}
            </DialogDescription>
          </DialogHeader>
          {pairingState &&
            (pairingExpired ? (
              <div className="flex justify-end">
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  disabled={busy === `pair:${pairingState.hostId}`}
                  onClick={() => startPairing(pairingState.hostId, pairingState.hostName)}
                  className="gap-1.5"
                >
                  {busy === `pair:${pairingState.hostId}` ? <Spinner className="size-[13px]" /> : <RefreshCw aria-hidden className="size-[14px]" />}
                  New code
                </Button>
              </div>
            ) : (
              <PairingPanel pairing={pairingState.pairing} />
            ))}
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
            isDesktop={isDesktop}
            selfLabel={selfLabel}
            selected={selected}
            onSelect={setSelected}
            details={cardFor(selected, false)}
          />
          <p className="text-[13px] text-subtle-foreground">
            Click a device to see its details, pair, connect or revoke access.
          </p>
        </>
      ) : (
        <div className="-mx-4 md:-mx-6">
          <SettingsSection title="Computers" footnote="Each one runs its own agents and sessions.">
            {rows.filter((row) => row.target.kind === "host").map((row) => <div key={row.key} className="px-4 py-3">{cardFor(row.target, true)}</div>)}
          </SettingsSection>
          <SettingsSection title="Phones and browsers" footnote="Paired with a code. Revoking one signs it out at once.">
            {rows.filter((row) => row.target.kind !== "host").map((row) => <div key={row.key} className="px-4 py-3">{cardFor(row.target, true)}</div>)}
            {clientCount === 0 && <p className="px-4 py-3 text-[13px] text-muted-foreground">None yet. Pair a phone to follow your sessions away from the desk.</p>}
          </SettingsSection>
        </div>
      )}
    </div>
  );
}
