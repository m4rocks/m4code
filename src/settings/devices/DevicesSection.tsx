import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Check,
  Copy,
  Globe,
  KeyRound,
  Laptop,
  Monitor,
  Plus,
  ShieldOff,
  Smartphone,
  TriangleAlert,
  Unplug,
} from "lucide-react";
import { useEffect, useMemo, useState, type FormEvent } from "react";
import { toast } from "sonner";

import { DeviceIcon } from "@/components/DeviceIcon";
import { messageOf } from "@/lib/errors";
import { cn } from "@/lib/utils";
import { deviceNameFromUserAgent, isCompleteCode, normalizeCode, pair } from "@/pairing/pairing";
import { usePlatform } from "@/platform/usePlatform";
import type { Pairing } from "@/protocol/Pairing";
import { api } from "@/runtime/api";
import { connectDiscoveredPeer, connectSavedHost, disconnectHost } from "@/runtime/boot";
import { normalizeHostUrl, readHostedPairingParams, useHosts } from "@/runtime/hosts";
import { useAppStore } from "@/runtime/store";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/ui/dialog";
import { Input } from "@/ui/input";
import { Spinner } from "@/ui/spinner";

import { DevicesMap, type SelectedMapTarget } from "./DevicesMap";
import {
  loadDeviceMapCache,
  saveDeviceMapCache,
  scanNetwork,
  type NetworkScanSnapshot,
  type ScannedClient,
  type ScannedHost,
} from "./deviceMap";
import { formatPairCode, momentLabel, remainingLabel } from "../settings.logic";

/** How often the map rescans the mesh on its own. There is no Scan button: the map just stays current. */
const RESCAN_MS = 60_000;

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

function ClientGlyph({ kind }: { kind: ScannedClient["kind"] }) {
  if (kind === "browser") return <Globe aria-hidden className="size-[17px]" />;
  if (kind === "mobile") return <Smartphone aria-hidden className="size-[17px]" />;
  return <Monitor aria-hidden className="size-[17px]" />;
}

const EMPTY_SNAPSHOT: NetworkScanSnapshot = {
  scannedAt: 0,
  hosts: [],
  clients: [],
  peerLinks: [],
};

/**
 * Settings → Devices: interactive, cached network-wide map of every connected desktop, discovered peer, and paired
 * web/mobile/desktop client across the entire mesh. Click any floating badge for details, pairing, connecting, or
 * revoking access.
 */
export function DevicesSection() {
  const platform = usePlatform();
  const isDesktop = platform?.kind === "desktop";
  const queryClient = useQueryClient();

  const environments = useAppStore((state) => state.environments);
  const primaryHostId = useAppStore((state) => state.primaryHostId);

  const orderedEnvs = useMemo(
    () =>
      Object.values(environments).sort(
        (a, b) => Number(b.isLocal) - Number(a.isLocal) || a.name.localeCompare(b.name),
      ),
    [environments],
  );
  const localEnv = orderedEnvs.find((env) => env.isLocal) ?? null;

  const envSignature = useMemo(
    () =>
      orderedEnvs
        .map((e) => `${e.id}:${e.status}:${e.peers.map((p) => `${p.hostId}:${p.reachable}:${p.clients?.length ?? 0}`).join(",")}`)
        .join("|"),
    [orderedEnvs],
  );

  const initialCached = useMemo(() => loadDeviceMapCache(), []);

  const networkQuery = useQuery<NetworkScanSnapshot>({
    queryKey: ["network-device-map", envSignature],
    queryFn: () => scanNetwork(useAppStore.getState().environments, { forceSync: true, cachedFallback: initialCached }),
    initialData: initialCached ?? undefined,
    initialDataUpdatedAt: initialCached?.scannedAt,
    staleTime: RESCAN_MS / 2,
    refetchInterval: RESCAN_MS,
    refetchOnWindowFocus: true,
    gcTime: 1000 * 60 * 30,
  });

  const snapshot: NetworkScanSnapshot = networkQuery.data ?? EMPTY_SNAPSHOT;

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

  const selfLabel = useMemo(() => {
    if (typeof navigator === "undefined") return "This browser";
    return deviceNameFromUserAgent(navigator.userAgent) || "This browser";
  }, []);

  // After a change the map rescans quietly; a failed scan keeps the last map rather than telling the user.
  const rescanNetwork = () => void queryClient.invalidateQueries({ queryKey: ["network-device-map"] });

  const handleRemoteHostChange = (value: string) => {
    const parsed = readHostedPairingParams(value);
    if (parsed !== null) {
      setRemoteHost(parsed.host);
      if (parsed.code) setRemoteCode(parsed.code);
      return;
    }
    setRemoteHost(value);
  };

  const normalizedRemote = normalizeHostUrl(remoteHost);
  const canConnectRemote = busy !== "connect-remote" && normalizedRemote !== null && isCompleteCode(remoteCode);

  const connectRemote = (event: FormEvent) => {
    event.preventDefault();
    if (!canConnectRemote || normalizedRemote === null) return;
    setBusy("connect-remote");
    setRemoteError(null);

    if (localEnv !== null) {
      void api
        .linkPeer(normalizedRemote.httpBaseUrl, remoteCode, localEnv.id)
        .then(async (summary) => {
          useHosts.getState().undismissPeer(summary.hostId);
          setRemoteHost("");
          setRemoteCode("");
          setShowConnectForm(false);
          await connectDiscoveredPeer(summary.hostId, localEnv.id, true);
          toast.success(`Linked with ${summary.hostName}`);
          rescanNetwork();
        })
        .catch((error: unknown) => {
          setRemoteError(messageOf(error));
        })
        .finally(() => setBusy(null));
      return;
    }

    const label = deviceNameFromUserAgent(navigator.userAgent);
    void pair(normalizedRemote.wsUrl, remoteCode, label)
      .then((outcome) => {
        if (!outcome.ok) {
          setRemoteError(outcome.message);
          return;
        }
        const saved = {
          id: outcome.environmentId ?? normalizedRemote.wsUrl,
          name: outcome.hostName ?? normalizedRemote.displayHost,
          url: normalizedRemote.wsUrl,
          token: outcome.token,
        };
        useHosts.getState().addHost(saved);
        connectSavedHost(saved);
        setRemoteHost("");
        setRemoteCode("");
        setShowConnectForm(false);
        toast.success(`Connected to ${saved.name}`);
        window.setTimeout(rescanNetwork, 600);
      })
      .finally(() => setBusy(null));
  };

  const handleDisconnectHost = (host: ScannedHost) => {
    setBusy(`disconnect:${host.id}`);
    const unlink =
      localEnv !== null && localEnv.id !== host.id
        ? api.unlinkPeer(host.id, localEnv.id).catch(() => undefined)
        : Promise.resolve();
    void unlink
      .then(() => {
        disconnectHost(host.id, true);
        setSelected(null);
        toast.success(`Disconnected from ${host.name}`);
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
      .then((answer) => {
        setPairingState({ hostId, hostName, pairing: answer });
        setNow(Date.now());
      })
      .catch((error: unknown) => {
        toast.error("Cannot start a pairing", { description: messageOf(error) });
      })
      .finally(() => setBusy(null));
  };

  const handleRevokeClient = (client: ScannedClient) => {
    setBusy(`revoke:${client.key}`);
    void api
      .revokeDevice(client.deviceId, client.hostId)
      .then(() => {
        const next: NetworkScanSnapshot = {
          ...snapshot,
          scannedAt: Date.now(),
          clients: snapshot.clients.filter((c) => c.key !== client.key),
        };
        saveDeviceMapCache(next);
        queryClient.setQueryData(["network-device-map", envSignature], next);
        setSelected(null);
        toast.success(`Revoked ${client.name}`);
        rescanNetwork();
      })
      .catch((error: unknown) => {
        toast.error(`Cannot revoke ${client.name}`, { description: messageOf(error) });
      })
      .finally(() => setBusy(null));
  };

  const selectedHost =
    selected?.kind === "host" ? snapshot.hosts.find((h) => h.id === selected.hostId) ?? null : null;
  const selectedClient =
    selected?.kind === "client" ? snapshot.clients.find((c) => c.key === selected.clientKey) ?? null : null;

  const visibleClientsCount = isDesktop
    ? snapshot.clients.length
    : snapshot.clients.filter((c) => !c.current).length;
  const connectedHostsCount = snapshot.hosts.filter((h) => h.connected).length;
  const discoveredHostsCount = snapshot.hosts.filter((h) => h.discovered).length;
  const defaultPairHost = localEnv ?? orderedEnvs[0] ?? null;

  const details = selectedHost ? (
    <div className="flex flex-col gap-3">
      <div className="flex min-w-0 flex-1 items-center gap-3">
        <div className="relative grid size-8 shrink-0 place-items-center rounded-md border border-border bg-background text-foreground">
          <DeviceIcon name={selectedHost.name} isLocal={selectedHost.isLocal} className="size-[17px]" />
          <span
            aria-hidden
            className={cn(
              "absolute -right-0.5 -bottom-0.5 size-2 rounded-full ring-2 ring-card",
              selectedHost.status === "open"
                ? "bg-state-open"
                : selectedHost.status === "connecting" || selectedHost.status === "reconnecting"
                  ? "bg-warning"
                  : "bg-muted-foreground/50",
            )}
          />
        </div>
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="truncate text-[14px] font-medium text-foreground">{selectedHost.name}</span>
            {selectedHost.isLocal ? (
              <Badge variant="secondary" className="h-4 px-1.5 text-[11px]">
                this computer
              </Badge>
            ) : null}
            <span className="text-[12px] text-subtle-foreground">
              {selectedHost.discovered
                ? selectedHost.viaHostName
                  ? `via ${selectedHost.viaHostName}`
                  : "not connected"
                : selectedHost.status === "open"
                  ? "Connected"
                  : selectedHost.status === "reconnecting"
                    ? "Reconnecting…"
                    : selectedHost.status === "connecting"
                      ? "Connecting…"
                      : "Offline"}
            </span>
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[12.5px] text-muted-foreground">
            {selectedHost.address ? (
              <>
                <code className="truncate font-mono text-[12px]">{selectedHost.address}</code>
                <CopyButton value={selectedHost.address} label="Copy address" />
              </>
            ) : null}
            <span className="text-subtle-foreground">
              · {snapshot.clients.filter((c) => c.hostId === selectedHost.id && (isDesktop || !c.current)).length}{" "}
              paired clients
            </span>
          </div>
        </div>
      </div>

      <div className="flex items-center justify-end gap-1.5">
        {selectedHost.connected ? (
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={busy === `pair:${selectedHost.id}`}
            onClick={() => {
              setSelected(null);
              startPairing(selectedHost.id, selectedHost.name);
            }}
            className="h-7 gap-1.5 px-2.5 text-xs"
          >
            {busy === `pair:${selectedHost.id}` ? <Spinner className="size-[13px]" /> : <KeyRound className="size-[15px]" />}
            Pair a device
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
        {selectedHost.connected && !selectedHost.isLocal ? (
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
        ) : null}
      </div>
    </div>
  ) : selectedClient ? (
    <div className="flex flex-col gap-3">
      <div className="flex min-w-0 flex-1 items-center gap-3">
        <div className="relative grid size-8 shrink-0 place-items-center rounded-md border border-border bg-background text-foreground">
          <ClientGlyph kind={selectedClient.kind} />
          <span
            aria-hidden
            className={cn(
              "absolute -right-0.5 -bottom-0.5 size-2 rounded-full ring-2 ring-card",
              selectedClient.online ? "bg-state-open" : "bg-muted-foreground/40",
            )}
          />
        </div>
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="truncate text-[14px] font-medium text-foreground">{selectedClient.name}</span>
            <Badge variant="secondary" className="h-4 px-1.5 text-[11px]">
              {selectedClient.kind === "browser"
                ? "web client"
                : selectedClient.kind === "mobile"
                  ? "mobile"
                  : "client"}
            </Badge>
            {selectedClient.current ? (
              <Badge variant="secondary" className="h-4 px-1.5 text-[11px]">
                this client
              </Badge>
            ) : null}
            <span className="text-[12px] text-subtle-foreground">
              {selectedClient.online ? "Online" : "Offline"}
            </span>
          </div>
          <p className="mt-0.5 text-[12.5px] text-muted-foreground">
            Paired on <span className="font-medium text-foreground">{selectedClient.hostName}</span>
            {" · "}
            Paired {momentLabel(selectedClient.pairedAt)}
            {selectedClient.lastSeenAt !== null ? ` · last seen ${momentLabel(selectedClient.lastSeenAt)}` : ""}
          </p>
        </div>
      </div>

      <div className="flex items-center justify-end gap-1.5">
        {selectedClient.current ? null : selectedClient.canRevoke ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={busy === `revoke:${selectedClient.key}`}
            onClick={() => handleRevokeClient(selectedClient)}
            className="h-7 gap-1.5 px-2.5 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive"
          >
            {busy === `revoke:${selectedClient.key}` ? (
              <Spinner className="size-[13px]" />
            ) : (
              <ShieldOff aria-hidden className="size-[15px]" />
            )}
            Revoke
          </Button>
        ) : (
          <span className="text-[12px] text-subtle-foreground">
            Connect to {selectedClient.hostName} to revoke
          </span>
        )}
      </div>
    </div>
  ) : selected?.kind === "self" ? (
    <div className="flex flex-col gap-3">
      <div className="flex min-w-0 flex-1 items-center gap-3">
        <div className="relative grid size-8 shrink-0 place-items-center rounded-md border border-border bg-background text-foreground">
          <Globe aria-hidden className="size-[17px]" />
          <span
            aria-hidden
            className="absolute -right-0.5 -bottom-0.5 size-2 rounded-full bg-state-open ring-2 ring-card"
          />
        </div>
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <span className="truncate text-[14px] font-medium text-foreground">{selfLabel}</span>
            <Badge variant="secondary" className="h-4 px-1.5 text-[11px]">
              this browser
            </Badge>
          </div>
          <p className="mt-0.5 text-[12.5px] text-muted-foreground">
            Connected to {connectedHostsCount} {connectedHostsCount === 1 ? "desktop" : "desktops"} in your mesh.
          </p>
        </div>
      </div>
      <Button
        type="button"
        size="sm"
        variant="secondary"
        onClick={() => {
          setSelected(null);
          setShowConnectForm(true);
        }}
        className="h-7 gap-1 self-end px-2.5 text-xs"
      >
        <Plus aria-hidden className="size-[15px]" />
        Connect desktop
      </Button>
    </div>
  ) : null;

  return (
    <div className="mx-3.5 mt-1 flex min-h-0 flex-1 flex-col gap-2.5">
      {/* Compact top toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5 text-[12.5px] text-muted-foreground">
          <Badge variant="secondary" className="h-5 gap-1 px-2 text-[12px] font-normal">
            <Laptop aria-hidden className="size-[13px]" />
            {connectedHostsCount} {connectedHostsCount === 1 ? "desktop" : "desktops"}
            {discoveredHostsCount > 0 ? ` (+${discoveredHostsCount})` : ""}
          </Badge>
          <Badge variant="secondary" className="h-5 gap-1 px-2 text-[12px] font-normal">
            <Globe aria-hidden className="size-[13px]" />
            {visibleClientsCount} {visibleClientsCount === 1 ? "client" : "clients"}
          </Badge>
        </div>

        <div className="flex items-center gap-1.5">
          {defaultPairHost ? (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={busy === `pair:${defaultPairHost.id}`}
              onClick={() => startPairing(defaultPairHost.id, defaultPairHost.name)}
              className="h-7 gap-1.5 px-2.5 text-xs"
            >
              {busy === `pair:${defaultPairHost.id}` ? <Spinner className="size-[13px]" /> : <KeyRound className="size-[15px]" />}
              Pair
            </Button>
          ) : null}
          <Button
            type="button"
            size="sm"
            variant="secondary"
            onClick={() => setShowConnectForm(true)}
            className="h-7 gap-1 px-2.5 text-xs"
          >
            <Plus aria-hidden className="size-[15px]" />
            Connect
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
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Connect another desktop</DialogTitle>
            <DialogDescription>
              Enter its address and the pairing code it shows under Settings, Devices, Pair.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={connectRemote} className="flex flex-col gap-2">
            <Input
              value={remoteHost}
              onChange={(event) => handleRemoteHostChange(event.target.value)}
              placeholder="my-mac.tailnet.ts.net or 100.64.0.5:8734"
              aria-label="Remote desktop address"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              className="font-mono text-xs"
            />
            <div className="flex gap-2">
              <Input
                value={remoteCode}
                onChange={(event) => setRemoteCode(normalizeCode(event.target.value))}
                placeholder="000000"
                aria-label="Remote pairing code"
                inputMode="numeric"
                maxLength={6}
                className="flex-1 font-mono text-xs tracking-[0.2em]"
              />
              <Button type="submit" disabled={!canConnectRemote} className="gap-1.5">
                {busy === "connect-remote" ? <Spinner className="size-[15px]" /> : <Plus className="size-[15px]" />}
                Link
              </Button>
            </div>
            {remoteError === null ? null : (
              <p role="alert" className="flex items-start gap-1.5 text-xs text-destructive">
                <TriangleAlert aria-hidden className="mt-0.5 size-[15px] shrink-0" />
                <span>{remoteError}</span>
              </p>
            )}
          </form>
        </DialogContent>
      </Dialog>

      <Dialog open={pairingState !== null} onOpenChange={(open) => (open ? undefined : setPairingState(null))}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Pair a device with {pairingState?.hostName}</DialogTitle>
            <DialogDescription>
              Open the address on the other device, or enter the code there.
              {pairingState ? ` The code ${remainingLabel(pairingState.pairing.expiresAt, now)}.` : null}
            </DialogDescription>
          </DialogHeader>
          {pairingState ? (
            <div className="flex flex-col gap-3">
              <div className="flex items-center justify-center gap-2 rounded-lg border border-border bg-card py-4">
                <span className="font-mono text-2xl font-semibold tracking-[0.3em] text-foreground">
                  {formatPairCode(pairingState.pairing.code)}
                </span>
                <CopyButton value={pairingState.pairing.code} label="Copy pairing code" />
              </div>
              <div className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
                <code className="min-w-0 flex-1 truncate font-mono text-[12px]">{pairingState.pairing.url}</code>
                <CopyButton value={pairingState.pairing.url} label="Copy pairing address" />
              </div>
            </div>
          ) : null}
        </DialogContent>
      </Dialog>

      {/* Interactive Devices Map */}
      <DevicesMap
        snapshot={snapshot}
        isDesktop={isDesktop}
        selfLabel={selfLabel}
        selected={selected}
        onSelect={setSelected}
        details={details}
      />

      <p className="px-0.5 text-[12.5px] text-subtle-foreground">
        Click a device on the map to see its details, pair, connect or revoke access.
      </p>
    </div>
  );
}
