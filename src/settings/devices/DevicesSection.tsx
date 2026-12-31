import { LoadingRows } from "@/ui/loading-rows";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowUpDown,
  Link2,
  List,
  Lock,
  LogOut,
  Monitor,
  MoreHorizontal,
  Network,
  Pencil,
  Plus,
  QrCode as QrCodeIcon,
  RefreshCw,
  Server,
  ShieldOff,
  Smartphone,
  Trash2,
  Unplug,
  type LucideIcon,
} from "lucide-react";
import { Fragment, useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { toast } from "sonner";

import { CopyButton } from "@/components/CopyButton";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { ClientIcon, DeviceIcon } from "@/components/DeviceIcon";
import { useNow } from "@/hooks/useNow";
import { messageOf } from "@/lib/errors";
import { cn } from "@/lib/utils";
import { answersAs, deviceNameFromUserAgent, pairingLink } from "@/pairing/pairing";
import { usePlatform } from "@/platform/usePlatform";
import type { ClientKind } from "@/protocol/ClientKind";
import type { NetworkAccess } from "@/protocol/NetworkMember";
import type { Pairing } from "@/protocol/Pairing";
import { api } from "@/runtime/api";
import { connectDiscoveredPeer, disconnectHost, reconfigureHost, reconnectHost } from "@/runtime/boot";
import { displayHostAddress, displayHostName, machineLabel, normalizeHostUrl, tailnetOf, useHosts, type SavedHost } from "@/runtime/hosts";
import {
  fullHost,
  removeFromNetwork,
  setAccess,
  unjoinedHosts,
  useAccessConflicts,
  useAccessOf,
} from "@/runtime/network";
import { isHeadless } from "@/runtime/networkState";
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
import { Segmented } from "@/ui/segmented";
import { Spinner } from "@/ui/spinner";

import { DeviceScopeSelect, FlagRow, SettingsSection, type DeviceScope } from "../rows";
import { usePendingActions } from "../fleetUpdates";
import { formatPairCode, momentLabel, remainingLabel, settingFlag } from "../settings.logic";
import {
  AccessRadioGroup,
  HostAccessBadge,
  NetworkAccessQuestion,
  type AccessOption,
} from "./AccessChoice";
import { AccessConflictNotice } from "./AccessConflictNotice";
import { DevicesMap, type SelectedMapTarget } from "./DevicesMap";
import { JoinCodeDialog } from "./JoinCodeDialog";
import { JoinNetworkDialog, type NetworkJoinTarget } from "./JoinNetworkDialog";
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
    <Button type="button" size="compact" variant="secondary" className={className} {...props}>
      {busy ? <Spinner className="size-3.5" /> : <Icon aria-hidden />}
      {children}
    </Button>
  );
}

/**
 * One device with its status and what can be done to it: a row of the list, or the card the map opens.
 *
 * The icon anchors to the top of the header and the `···` overflow `menu` sits at the top-right on every screen
 * size so secondary actions never clip on narrow viewports.
 */
function DetailCard({
  icon,
  dotClass,
  name,
  tags,
  status,
  detail,
  actions,
  menu,
  row,
}: {
  icon: ReactNode;
  dotClass: string;
  name: string;
  tags: (ReactNode | false)[];
  status?: string;
  detail: ReactNode;
  actions: ReactNode;
  /** The `···` overflow menu trigger, rendered at the top-right of the header on every screen size. */
  menu?: ReactNode;
  /** On one line, as the list shows it. */
  row: boolean;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-start gap-3">
        <div className="flex min-w-0 flex-1 items-start gap-3">
          <div className="relative mt-0.5 grid size-8 shrink-0 place-items-center rounded-md bg-background text-foreground">
            {icon}
            <span aria-hidden className={cn("absolute -right-0.5 -bottom-0.5 size-2 rounded-full ring-2 ring-card", dotClass)} />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="truncate text-sm font-medium text-foreground">{name}</span>
              {tags.map((tag, index) =>
                tag ? (
                  <Fragment key={index}>
                    {typeof tag === "string" ? (
                      <Badge variant="secondary" className="h-4 px-1.5 text-xs">{tag}</Badge>
                    ) : (
                      tag
                    )}
                  </Fragment>
                ) : null,
              )}
              {status !== undefined && <span className="text-xs text-subtle-foreground">{status}</span>}
            </div>
            <div className="mt-0.5 text-2sm text-muted-foreground">{detail}</div>
            {row && <div className="mt-1.5 flex items-center gap-1.5 empty:hidden md:hidden">{actions}</div>}
          </div>
          {menu && <div className="shrink-0">{menu}</div>}
        </div>
        {row && <div className="hidden shrink-0 items-center gap-1.5 empty:hidden md:flex">{actions}</div>}
      </div>
      {!row && <div className="flex items-center justify-end gap-1.5 empty:hidden pl-11">{actions}</div>}
    </div>
  );
}

const CLIENT_LABELS: Record<ClientKind, string> = { browser: "web client", mobile: "mobile", desktop: "client" };

function hostStatusText(host: ScannedHost): string {
  if (host.discovered && !host.reachable) return "Not reachable";
  if (host.discovered) return host.viaHostName ? `via ${host.viaHostName}` : "not connected";
  if (host.status === "open") return "Connected";
  if (host.status === "reconnecting") return "Reconnecting…";
  if (host.status === "connecting") return "Connecting…";
  return "Offline";
}

const ADD_DEVICE_ACCESS_OPTIONS: readonly AccessOption[] = [
  {
    value: "full",
    label: "Phone, browser or your own computer",
    description: "Full access. It can use and control all your computers.",
  },
  {
    value: "controlled",
    label: "Server",
    description: "Controlled only. You can use it, but it cannot reach your other computers.",
  },
];

function PairingPanel({ pairing, access, hostId }: { pairing: Pairing; access: NetworkAccess; hostId: string }) {
  const phoneLink = pairingLink(pairing.url, pairing.code);
  const [enablingHttps, setEnablingHttps] = useState(false);
  const [httpsError, setHttpsError] = useState<string | null>(null);
  const machine = /^https?:\/\//.test(pairing.url) ? machineLabel(pairing.url) : null;
  const full = access === "full";
  const machineName =
    machine !== null ? (
      <code className="rounded-xs bg-muted px-1 font-mono text-foreground">{machine}</code>
    ) : (
      "this computer"
    );

  return (
    <div className={cn("flex flex-col gap-4", full && "sm:flex-row sm:items-stretch")}>
      {full && (
        <div className="flex flex-col items-center gap-2 sm:w-44">
          {phoneLink ? (
            <>
              <QrCode value={phoneLink} label="Pairing QR code" className="size-44 rounded-lg" />
              <span className="flex items-center gap-1 text-xs text-muted-foreground">
                <Smartphone aria-hidden className="size-3.5" />
                Scan with your phone
                <CopyButton value={phoneLink} label="Copy pairing link" className={copyClass} />
              </span>
            </>
          ) : (
            <div className="flex size-44 flex-col items-center justify-center gap-2 rounded-lg bg-inset p-3 text-center text-xs text-muted-foreground">
              <span>Remote access needs HTTPS to pair a phone by scanning.</span>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={enablingHttps}
                className="h-7 gap-1.5 px-2.5 text-xs"
                onClick={() => {
                  setEnablingHttps(true);
                  setHttpsError(null);
                  void api
                    .enableTailscaleHttps(hostId)
                    .then(() =>
                      toast.success("HTTPS enabled", { description: "New pairing codes will include a scannable link." }),
                    )
                    .catch((err: unknown) => setHttpsError(messageOf(err)))
                    .finally(() => setEnablingHttps(false));
                }}
              >
                {enablingHttps ? <Spinner className="size-3.5" /> : <Lock aria-hidden className="size-3.5" />}
                Enable HTTPS
              </Button>
              {httpsError !== null && (
                <p role="alert" className="text-xs text-destructive">
                  {httpsError}
                </p>
              )}
            </div>
          )}
        </div>
      )}
      <div className="flex min-w-0 flex-1 flex-col justify-center gap-3">
        <div className="flex items-center justify-center gap-2 rounded-lg bg-card py-3">
          <span className="font-mono text-2xl font-semibold tracking-[0.3em] text-foreground">
            {formatPairCode(pairing.code)}
          </span>
          <CopyButton value={pairing.code} label="Copy pairing code" className={copyClass} />
        </div>
        {full ? (
          <p className="text-2sm leading-relaxed text-muted-foreground">
            <Monitor aria-hidden className="mr-1 inline size-3.5 align-[-2px]" />
            Or type it in: on the other device choose Join with a code, then enter {machineName} and this code.
          </p>
        ) : (
          <p className="text-2sm leading-relaxed text-muted-foreground">
            <Server aria-hidden className="mr-1 inline size-3.5 align-[-2px]" />
            On that computer, open Settings → Devices → Join with a code. Enter {machineName} and this code.
          </p>
        )}
      </div>
    </div>
  );
}

interface Paired {
  hostId: string;
  hostName: string;
  pairing: Pairing;
  access: NetworkAccess;
}

/** A code until it runs out, then the way to another. */
function PairingCode({
  hostId,
  hostName,
  pairing,
  access,
  busy,
  onRenew,
  onAccessChange,
}: {
  hostId: string;
  hostName: string;
  pairing: Pairing;
  access: NetworkAccess;
  busy: boolean;
  onRenew: () => void;
  onAccessChange: (access: NetworkAccess) => void;
}) {
  const now = useNow(1000);
  const expired = pairing.expiresAt <= now;
  const hostAccess = useAccessOf(hostId);
  const controlledHost = hostAccess === "controlled";
  const effectiveAccess: NetworkAccess = controlledHost ? "full" : access;
  return (
    <>
      <DialogHeader>
        <DialogTitle>Add a device to {hostName}</DialogTitle>
        <DialogDescription>
          {expired ? "This code has expired." : `The code ${remainingLabel(pairing.expiresAt, now)} and works once.`}
        </DialogDescription>
      </DialogHeader>
      {controlledHost ? (
        <p className="rounded-lg bg-card px-3 py-2.5 text-2sm leading-relaxed text-muted-foreground">
          This computer is Controlled only. The code gives access to this computer alone.
        </p>
      ) : (
        <AccessRadioGroup
          legend="Who is this code for?"
          value={access}
          onChange={onAccessChange}
          options={ADD_DEVICE_ACCESS_OPTIONS}
          disabled={busy}
        />
      )}
      {expired ? (
        <div className="flex justify-end">
          <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={onRenew}>
            {busy ? <Spinner className="size-3.5" /> : <RefreshCw aria-hidden className="size-3.5" />}
            New code
          </Button>
        </div>
      ) : (
        <PairingPanel pairing={pairing} access={effectiveAccess} hostId={hostId} />
      )}
    </>
  );
}

function AccessEditDialog({
  host,
  onCancel,
  onApply,
}: {
  host: ScannedHost;
  onCancel: () => void;
  onApply: (access: NetworkAccess) => void;
}) {
  const current = useAccessOf(host.id);
  const [value, setValue] = useState<NetworkAccess>(current);
  const consequence =
    value === current
      ? null
      : value === "full"
        ? `${host.name} will be able to run agents and open terminals on all your computers.`
        : `${host.name} loses access to your other computers right away. Computers that are off follow when they return.`;
  return (
    <>
      <DialogHeader>
        <DialogTitle>Change access for {host.name}</DialogTitle>
        <DialogDescription>Can it control your other computers?</DialogDescription>
      </DialogHeader>
      <NetworkAccessQuestion
        legend={`What ${host.name} may do`}
        hideLegend
        value={value}
        onChange={setValue}
      />
      {consequence !== null && (
        <p className="text-2sm leading-relaxed text-muted-foreground">{consequence}</p>
      )}
      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button type="button" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="button" disabled={value === current} onClick={() => onApply(value)}>
          Change access
        </Button>
      </div>
    </>
  );
}

/** Renames a saved host on this device only: an alias over the name the computer reports for itself. */
function RenameHostDialog({ host, saved, onClose }: { host: ScannedHost; saved: SavedHost; onClose: () => void }) {
  const [value, setValue] = useState(saved.alias ?? "");
  const queryClient = useQueryClient();
  return (
    <>
      <DialogHeader>
        <DialogTitle>Rename {host.name}</DialogTitle>
        <DialogDescription>
          A name only this device shows. Leave it empty to use the computer's own name again.
        </DialogDescription>
      </DialogHeader>
      <Input
        value={value}
        onChange={(event) => setValue(event.target.value)}
        placeholder={host.name}
        aria-label="Display name"
        autoFocus
      />
      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button type="button" variant="ghost" onClick={onClose}>
          Cancel
        </Button>
        <Button
          type="button"
          onClick={() => {
            useHosts.getState().renameHost(saved.id, value);
            // Show the new name at once on the mounted host, without waiting for its next welcome.
            const env = useAppStore.getState().environments[saved.id];
            if (env !== undefined) {
              const alias = useHosts.getState().hosts.find((entry) => entry.id === saved.id)?.alias;
              useAppStore
                .getState()
                .upsertEnvironment({ id: env.id, name: displayHostName({ name: env.welcome?.host.hostName || env.name, alias }) });
            }
            // The map and the client rows name hosts from the last scan: rescan now rather than in 30 seconds.
            void queryClient.invalidateQueries({ queryKey: ["network-device-map"] });
            onClose();
          }}
        >
          Save
        </Button>
      </div>
    </>
  );
}

/** Moves a saved host to a new address; anything outside Tailscale (and loopback) is refused with the reason. */
function EditAddressDialog({ host, saved, onClose }: { host: ScannedHost; saved: SavedHost; onClose: () => void }) {
  const [value, setValue] = useState(displayHostAddress(saved.url));
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);

  const save = async () => {
    const normalized = normalizeHostUrl(value);
    if (normalized === null) {
      setError(`"${value.trim()}" is not a Tailscale address this app can reach.`);
      return;
    }
    // Probe the address before moving anything: it must answer as the same computer, or the saved URL and the live
    // connection stay exactly as they are.
    setChecking(true);
    setError(null);
    let verified = false;
    try {
      verified = await answersAs(normalized.wsUrl, saved.id);
    } catch {
      verified = false;
    }
    setChecking(false);
    if (!verified) {
      setError("Could not verify this computer at that address. Check that it is reachable and is the same device.");
      return;
    }
    try {
      useHosts.getState().updateHostUrl(saved.id, value);
    } catch (err) {
      setError(messageOf(err));
      return;
    }
    reconfigureHost(saved.id);
    onClose();
    // The live display name (alias included), not the name the dialog opened with.
    const env = useAppStore.getState().environments[saved.id];
    const liveName = displayHostName({
      name: env?.welcome?.host.hostName || env?.name || host.name,
      alias: useHosts.getState().hosts.find((entry) => entry.id === saved.id)?.alias,
    });
    toast.success(`Connecting to ${liveName} at the new address`);
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>Edit address for {host.name}</DialogTitle>
        <DialogDescription>
          A Tailscale address (`*.ts.net`, a `100.` tailnet IP) or loopback. The connection moves there at once.
        </DialogDescription>
      </DialogHeader>
      <Input
        value={value}
        onChange={(event) => setValue(event.target.value)}
        aria-label="Host address"
        autoFocus
      />
      {error !== null && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button type="button" variant="ghost" onClick={onClose}>
          Cancel
        </Button>
        <Button type="button" disabled={checking} onClick={() => void save()}>
          {checking ? "Checking…" : "Save"}
        </Button>
      </div>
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
  // The scan reads host and peer state, so a signature of what it reads invalidates the one cached map when that
  // changes — without putting the state into the query key, which would keep a cached snapshot per change.
  const networkSignature = useMemo(
    () =>
      envs
        .map((env) =>
          [
            env.id,
            env.name,
            env.url,
            env.address ?? "",
            env.status,
            env.isLocal ? "1" : "0",
            env.welcome?.host.address ?? "",
            env.welcome?.access ?? env.access ?? "",
            env.lastError ?? "",
            env.peers
              .map((peer) =>
                [
                  peer.hostId,
                  peer.hostName,
                  peer.address ?? "",
                  peer.linked ? "1" : "0",
                  peer.reachable ? "1" : "0",
                  peer.access ?? "",
                  peer.viaHostId ?? "",
                  peer.lastError ?? "",
                  peer.clients.length,
                ].join(","),
              )
              .join(";"),
          ].join("|"),
        )
        .join("\n"),
    [envs],
  );
  const previousNetworkSignature = useRef(networkSignature);
  useEffect(() => {
    if (previousNetworkSignature.current === networkSignature) return;
    previousNetworkSignature.current = networkSignature;
    void queryClient.invalidateQueries({ queryKey: ["network-device-map"] });
  }, [networkSignature, queryClient]);
  const primaryHostId = useAppStore((s) => s.primaryHostId);
  const conflicts = useAccessConflicts();
  // Until the user says whom to trust, neither side of a dispute has an access level worth showing.
  const disputed = new Set(conflicts.flatMap((conflict) => [conflict.firstId, conflict.secondId]));
  const { isBusy, run } = usePendingActions();

  const localEnv = envs.find((e) => e.isLocal) ?? null;
  const tailnet = useMemo(
    () => envs.map((e) => tailnetOf(e.welcome?.host.address ?? e.address ?? e.url)).find(Boolean) ?? null,
    [envs],
  );
  const networkQuery = useQuery<NetworkScanSnapshot>({
    queryKey: ["network-device-map"],
    queryFn: () => scanNetwork(useAppStore.getState().environments),
    placeholderData: keepPreviousData,
    staleTime: RESCAN_MS / 2,
    refetchInterval: RESCAN_MS,
    // Env and peer changes may have happened while Settings → Devices was closed; scan again on reopen.
    refetchOnMount: "always",
    gcTime: 1000 * 60 * 30,
  });

  const snapshot = networkQuery.data ?? EMPTY_SNAPSHOT;
  const [selected, setSelected] = useState<SelectedMapTarget | null>(null);
  const [pendingAction, setPendingAction] = useState<
    | { kind: "disconnect"; host: ScannedHost }
    | { kind: "revoke"; client: ScannedClient }
    | { kind: "remove"; host: ScannedHost }
    | { kind: "leave" }
    | null
  >(null);
  const [joinOpen, setJoinOpen] = useState(false);
  const [pairingState, setPairingState] = useState<Paired | null>(null);
  const [networkJoinTarget, setNetworkJoinTarget] = useState<NetworkJoinTarget | null>(null);
  const [accessEditHost, setAccessEditHost] = useState<ScannedHost | null>(null);
  const [renameTarget, setRenameTarget] = useState<ScannedHost | null>(null);
  const [addressTarget, setAddressTarget] = useState<ScannedHost | null>(null);
  const pendingJoins = useHosts((state) => state.pendingJoins);
  const savedHosts = useHosts((state) => state.hosts);
  const pendingJoinIds = useMemo(() => new Set(pendingJoins.map((join) => join.hostId)), [pendingJoins]);
  const unjoined = useMemo(
    () => unjoinedHosts(Object.fromEntries(envs.map((env) => [env.id, env])), undefined, pendingJoins),
    [envs, pendingJoins],
  );

  const selfLabel = deviceNameFromUserAgent(navigator.userAgent);

  // A saved host's user-chosen alias overrides the name the computer reports, everywhere it is listed here.
  const displayName = (id: string, fallback: string): string =>
    displayHostName({ name: fallback, alias: savedHosts.find((host) => host.id === id)?.alias });
  const renameSaved = renameTarget === null ? undefined : savedHosts.find((host) => host.id === renameTarget.id);
  const addressSaved = addressTarget === null ? undefined : savedHosts.find((host) => host.id === addressTarget.id);

  // Tailscale HTTPS trouble on the scoped host is worth surfacing before the user hits a dead end.
  const checksQuery = useQuery({
    queryKey: ["platform", "checks", hostId ?? null],
    queryFn: () => api.platformChecks(hostId),
    staleTime: 30_000,
  });
  const httpsError = checksQuery.data?.tailscale.httpsError ?? null;
  const [enablingHttps, setEnablingHttps] = useState(false);
  const enableHttps = () => {
    setEnablingHttps(true);
    void api
      .enableTailscaleHttps(hostId)
      .then(() => {
        toast.success("HTTPS enabled");
        void queryClient.invalidateQueries({ queryKey: ["platform", "checks"] });
      })
      .catch((err: unknown) => toast.error("Could not enable HTTPS", { description: messageOf(err) }))
      .finally(() => setEnablingHttps(false));
  };

  const rescanNetwork = () => void queryClient.invalidateQueries({ queryKey: ["network-device-map"] });

  const handleDisconnectHost = async (host: ScannedHost) => {
    await disconnectHost(host.id);
    setSelected(null);
    toast.success(`Disconnected from ${host.name}`);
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

  const startPairing = (hostId: string, hostName: string, access: NetworkAccess = "full") =>
    void run(`pair:${hostId}`, () => api
      .pairDevice(hostId, access)
      .then((pairing) => setPairingState({ hostId, hostName, pairing, access }))
      .catch((err: unknown) => toast.error("Cannot add a device", { description: messageOf(err) })));

  const handleSetAccess = (host: ScannedHost, access: NetworkAccess) => {
    void run(`access:${host.id}`, () => setAccess(host.id, access)
      .then(() => {
        toast.success(`${host.name} is now ${access === "full" ? "Full access" : "Controlled only"}`);
        setSelected(null);
        rescanNetwork();
      })
      .catch((err: unknown) => toast.error(`Cannot change access for ${host.name}`, { description: messageOf(err) })));
  };

  const handleRemoveHost = (host: ScannedHost) => {
    void run(`remove:${host.id}`, () => removeFromNetwork(host.id)
      .then(() => {
        toast.success(`Removed ${host.name} from the network`);
        setSelected(null);
        rescanNetwork();
      })
      .catch((err: unknown) => toast.error(`Cannot remove ${host.name}`, { description: messageOf(err) })));
  };

  const handleLeaveNetwork = () => {
    if (!localEnv) return;
    const localId = localEnv.id;
    void run(`leave:${localId}`, () => api.unlinkPeer(localId, localId)
      .then(() => {
        toast.success("Left the network");
        setSelected(null);
        rescanNetwork();
      })
      .catch((err: unknown) => toast.error("Cannot leave the network", { description: messageOf(err) })));
  };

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
        queryClient.setQueryData(["network-device-map"], next);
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
    const isOpen = host.connected && host.status === "open";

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
    }

    const hostEnv = envs.find((e) => e.id === host.id);
    const canPair = isOpen && settingFlag(hostEnv?.settings ?? null, "tailscale_serve", true);
    const anchorId = host.isLocal ? null : fullHost(host.id);
    const anchorEnv = anchorId === null ? undefined : envs.find((env) => env.id === anchorId);
    const canManage =
      anchorId !== null &&
      anchorEnv !== undefined &&
      anchorEnv.peers.some((peer) => peer.hostId === host.id);
    // A phone or browser can also just sign itself out of one computer, which stays in the network.
    const showDisconnect = host.connected && !host.isLocal && (!canManage || !envs.some((env) => env.isLocal));
    // A Controlled only computer sees no peers, and still is in a network.
    const canLeave = host.isLocal && ((hostEnv?.peers.length ?? 0) > 0 || hostEnv?.access === "controlled");
    // A saved remote host can be renamed on this device and moved to a new address.
    const saved = savedHosts.find((entry) => entry.id === host.id);
    const canEditSaved = saved !== undefined && !host.isLocal;
    const hasOtherActions = canPair || canManage || showDisconnect || canLeave;
    const hasOverflow = hasOtherActions || canEditSaved;

    const disconnectItem = (
      <DropdownMenuItem onClick={() => setPendingAction({ kind: "disconnect", host })}>
        <Unplug className="size-3.5" />
        Disconnect
      </DropdownMenuItem>
    );
    const overflowMenu = hasOverflow ? (
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button type="button" size="icon-compact" variant="ghost" className="text-muted-foreground" aria-label={`Actions for ${displayName(host.id, host.name)}`}>
            <MoreHorizontal className="size-4" />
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
              <QrCodeIcon className="size-3.5" />
              Add a device
            </DropdownMenuItem>
          )}
          {canManage && (
            <>
              {canPair && <DropdownMenuSeparator />}
              <DropdownMenuItem
                onClick={() => {
                  setSelected(null);
                  setAccessEditHost(host);
                }}
              >
                <ArrowUpDown className="size-3.5" />
                Change access…
              </DropdownMenuItem>
              {showDisconnect && disconnectItem}
              <DropdownMenuItem
                variant="destructive"
                onClick={() => setPendingAction({ kind: "remove", host })}
              >
                <Trash2 className="size-3.5" />
                Remove from network
              </DropdownMenuItem>
            </>
          )}
          {showDisconnect && !canManage && (
            <>
              {canPair && <DropdownMenuSeparator />}
              {disconnectItem}
            </>
          )}
          {canLeave && (
            <>
              {canPair && <DropdownMenuSeparator />}
              <DropdownMenuItem
                variant="destructive"
                onClick={() => setPendingAction({ kind: "leave" })}
              >
                <LogOut className="size-3.5" />
                Leave network
              </DropdownMenuItem>
            </>
          )}
          {canEditSaved && saved !== undefined && (
            <>
              {hasOtherActions && <DropdownMenuSeparator />}
              <DropdownMenuItem
                onClick={() => {
                  setSelected(null);
                  setRenameTarget(host);
                }}
              >
                <Pencil className="size-3.5" />
                Rename…
              </DropdownMenuItem>
              <DropdownMenuItem
                onClick={() => {
                  setSelected(null);
                  setAddressTarget(host);
                }}
              >
                <Link2 className="size-3.5" />
                Edit address…
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    ) : null;

    return (
      <DetailCard
        row={row}
        icon={<DeviceIcon hostId={host.id} name={host.name} className="size-4" />}
        dotClass={
          host.status === "open" ? "bg-state-open" : connecting || host.status === "reconnecting" ? "bg-warning" : "bg-muted-foreground/50"
        }
        name={displayName(host.id, host.name)}
        tags={[!disputed.has(host.id) && <HostAccessBadge key="access" hostId={host.id} />, host.isLocal && "this computer"]}
        status={hostStatusText(host)}
        detail={
          <>
            <span className="flex flex-wrap items-center gap-1.5">
              {host.address && (
                <span className="flex min-w-0 max-w-full items-center gap-1.5">
                  <code className="truncate font-mono text-2sm">{host.address}</code>
                  <CopyButton value={host.address} label="Copy address" className={cn(copyClass, "max-md:-my-2")} />
                </span>
              )}
              {paired > 0 && <span className="text-subtle-foreground">{paired} paired</span>}
            </span>
            {host.status !== "open" && host.lastError !== null && (
              <span className="mt-0.5 block text-2sm text-warning">{host.lastError}</span>
            )}
          </>
        }
        actions={primaryButton}
        menu={overflowMenu}
      />
    );
  };

  const clientCard = (client: ScannedClient, row: boolean) => {
    const label = CLIENT_LABELS[client.kind];
    const revoking = isBusy(`revoke:${client.key}`);
    return (
      <DetailCard
        row={row}
        icon={<ClientIcon kind={client.kind} className="size-4" />}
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
            <span className="text-xs text-subtle-foreground">Connect to {client.hostName} to revoke</span>
          )
        }
      />
    );
  };

  const selfCard = (row: boolean) => (
    <DetailCard
      row={row}
      icon={<ClientIcon kind={platformKind} className="size-4" />}
      dotClass="bg-state-open"
      name={selfLabel}
      tags={["this browser"]}
      detail={`Connected to ${connectedHostsCount} ${connectedHostsCount === 1 ? "desktop" : "desktops"}`}
      actions={row ? null : (
        <ActionButton icon={Link2}
          onClick={() => {
            setSelected(null);
            setJoinOpen(true);
          }}>
          Join with a code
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

  const hostName = (id: string) =>
    displayName(
      id,
      snapshot.hosts.find((host) => host.id === id)?.name ??
        envs.find((env) => env.id === id)?.name ??
        useHosts.getState().hosts.find((host) => host.id === id)?.name ??
        id,
    );
  const bannerItems: { hostId: string; name: string; anchorId?: string; pending: boolean }[] = [];
  for (const entry of unjoined) {
    bannerItems.push({
      hostId: entry.hostId,
      name: hostName(entry.hostId),
      anchorId: entry.anchorId,
      pending: pendingJoinIds.has(entry.hostId),
    });
  }
  for (const pending of pendingJoins) {
    if (!bannerItems.some((item) => item.hostId === pending.hostId)) {
      bannerItems.push({ hostId: pending.hostId, name: hostName(pending.hostId), pending: true });
    }
  }

  return (
    <div className="mx-4 flex min-h-0 flex-1 flex-col gap-3 md:mx-6">
      <AccessConflictNotice conflict={conflicts[0] ?? null} onRemoved={rescanNetwork} />
      {httpsError !== null && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--panel-radius)] bg-card px-4 py-3"
        >
          <p className="min-w-0 text-sm leading-snug text-warning">{httpsError}</p>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={enablingHttps}
            onClick={enableHttps}
            className="h-7 gap-1.5 px-2.5 text-xs"
          >
            {enablingHttps ? <Spinner className="size-3.5" /> : <Lock aria-hidden className="size-3.5" />}
            Enable HTTPS
          </Button>
        </div>
      )}
      <div className="rounded-[var(--panel-radius)] bg-card">
        <FlagRow
          settings={settings}
          path="tailscale_serve"
          hostId={hostId}
          label="Remote access"
          description="Let other devices connect over Tailscale. Restart m4code on that computer after changing this setting."
          beside={<DeviceScopeSelect {...scope} ariaLabel="Device for remote access" />}
        />
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Segmented
          role="radiogroup"
          label="View"
          value={view}
          onPick={setView}
          options={[
            { id: "list", label: <><List aria-hidden /> List</> },
            { id: "map", label: <><Network aria-hidden /> Map</> },
          ]}
        />

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" size="compact" variant="secondary">
              <Plus />
              Add
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem
              disabled={defaultPairHost === undefined || isBusy(`pair:${defaultPairHost?.id ?? ""}`)}
              onClick={() => {
                if (defaultPairHost) startPairing(defaultPairHost.id, defaultPairHost.name);
              }}
            >
              <QrCodeIcon className="size-3.5" />
              Add a device
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => setJoinOpen(true)}>
              <Link2 className="size-3.5" />
              Join with a code
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      {bannerItems.length > 0 && (
        <div className="flex flex-col gap-2">
          {bannerItems.map((item) => (
            <div
              key={item.hostId}
              className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--panel-radius)] bg-card px-4 py-3"
            >
              <p className="min-w-0 text-2sm leading-snug text-foreground">
                {item.name} is not in your network yet.
              </p>
              {item.pending ? (
                <span className="text-xs text-subtle-foreground">Joins when both computers are online</span>
              ) : (
                <Button
                  type="button"
                  size="compact"
                  variant="secondary"
                  onClick={() => {
                    const hostEnv = envs.find((env) => env.id === item.hostId);
                    const address =
                      normalizeHostUrl(hostEnv?.welcome?.host.address ?? hostEnv?.address ?? hostEnv?.url ?? "")
                        ?.httpBaseUrl ?? null;
                    setNetworkJoinTarget({
                      hostId: item.hostId,
                      anchorId: item.anchorId,
                      name: item.name,
                      address,
                      initialHeadless: isHeadless(hostEnv?.welcome?.host),
                    });
                  }}
                >
                  <Plus />
                  Add to network
                </Button>
              )}
            </div>
          ))}
        </div>
      )}

      {joinOpen && (
        <Dialog open onOpenChange={(open) => !open && setJoinOpen(false)}>
          <DialogContent className="sm:max-w-sm">
            <JoinCodeDialog
              localEnv={localEnv}
              tailnet={tailnet}
              onClose={() => setJoinOpen(false)}
              onChanged={rescanNetwork}
            />
          </DialogContent>
        </Dialog>
      )}

      <Dialog open={accessEditHost !== null} onOpenChange={(open) => !open && setAccessEditHost(null)}>
        <DialogContent className="sm:max-w-sm">
          {accessEditHost && (
            <AccessEditDialog
              key={accessEditHost.id}
              host={accessEditHost}
              onCancel={() => setAccessEditHost(null)}
              onApply={(access) => {
                const host = accessEditHost;
                setAccessEditHost(null);
                handleSetAccess(host, access);
              }}
            />
          )}
        </DialogContent>
      </Dialog>

      {renameTarget !== null && renameSaved !== undefined && (
        <Dialog open onOpenChange={(open) => !open && setRenameTarget(null)}>
          <DialogContent className="sm:max-w-sm">
            <RenameHostDialog
              key={renameTarget.id}
              host={renameTarget}
              saved={renameSaved}
              onClose={() => setRenameTarget(null)}
            />
          </DialogContent>
        </Dialog>
      )}
      {addressTarget !== null && addressSaved !== undefined && (
        <Dialog open onOpenChange={(open) => !open && setAddressTarget(null)}>
          <DialogContent className="sm:max-w-sm">
            <EditAddressDialog
              key={addressTarget.id}
              host={addressTarget}
              saved={addressSaved}
              onClose={() => setAddressTarget(null)}
            />
          </DialogContent>
        </Dialog>
      )}

      <JoinNetworkDialog
        target={networkJoinTarget}
        onClose={() => setNetworkJoinTarget(null)}
        onDone={rescanNetwork}
      />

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
          This device stops using {pendingAction.host.name}. The network does not change.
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
          This signs {pendingAction.client.name} out of every computer. Computers that are off follow when they
          return.
        </ConfirmDialog>
      )}
      {pendingAction?.kind === "remove" && (
        <ConfirmDialog
          size="sm"
          title={`Remove ${pendingAction.host.name} from the network?`}
          action="Remove from network"
          variant="destructive"
          onConfirm={() => {
            const target = pendingAction.host;
            setPendingAction(null);
            handleRemoveHost(target);
          }}
          onCancel={() => setPendingAction(null)}
        >
          Every computer revokes its access. It needs a new code to come back.
        </ConfirmDialog>
      )}
      {pendingAction?.kind === "leave" && (
        <ConfirmDialog
          size="sm"
          title="Leave the network?"
          action="Leave network"
          variant="destructive"
          onConfirm={() => {
            setPendingAction(null);
            handleLeaveNetwork();
          }}
          onCancel={() => setPendingAction(null)}
        >
          This computer leaves the network, and every device paired with it is signed out.
        </ConfirmDialog>
      )}
      <Dialog open={pairingState !== null} onOpenChange={(open) => !open && setPairingState(null)}>
        <DialogContent className="sm:max-w-md">
          {pairingState && (
            <PairingCode
              key={pairingState.pairing.code}
              hostId={pairingState.hostId}
              hostName={pairingState.hostName}
              pairing={pairingState.pairing}
              access={pairingState.access}
              busy={isBusy(`pair:${pairingState.hostId}`)}
              onRenew={() => startPairing(pairingState.hostId, pairingState.hostName, pairingState.access)}
              onAccessChange={(access) => {
                if (access === pairingState.access) return;
                startPairing(pairingState.hostId, pairingState.hostName, access);
              }}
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
          <p className="text-2sm text-subtle-foreground">
            Click a device to see its details and what you can do with it.
          </p>
        </>
      ) : (
        <div className="-mx-4 pt-2 md:-mx-6">
          <SettingsSection
            title="Your devices"
            footnote="Computers run their own agents and sessions. Phones and browsers use them, and revoking one signs it out at once."
          >
            {showSelf && <div className="px-4 py-3">{selfCard(true)}</div>}
            {snapshot.hosts.map((host) => <div key={host.id} className="px-4 py-3">{hostCard(host, true)}</div>)}
            {snapshot.clients.map((client) => <div key={client.key} className="px-4 py-3">{clientCard(client, true)}</div>)}
            {!showSelf && snapshot.clients.length === 0 && <p className="px-4 py-3 text-2sm text-muted-foreground">No phone or browser yet. Add one to follow your sessions away from the desk.</p>}
          </SettingsSection>
        </div>
      )}
    </div>
  );
}
