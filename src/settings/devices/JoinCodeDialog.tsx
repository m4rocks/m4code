import { Link2, TriangleAlert } from "lucide-react";
import { useState, type FormEvent } from "react";
import { toast } from "sonner";

import { messageOf } from "@/lib/errors";
import { deviceNameFromUserAgent, hostIsHeadless, isCompleteCode, normalizeCode, pair } from "@/pairing/pairing";
import { api } from "@/runtime/api";
import { connectDiscoveredPeer, connectSavedHost } from "@/runtime/boot";
import { displayHostAddress, normalizeHostUrl, readHostedPairingParams, useHosts, type SavedHost } from "@/runtime/hosts";
import { useAccessOf } from "@/runtime/network";
import { isHeadless } from "@/runtime/networkState";
import { useAppStore, type EnvironmentState } from "@/runtime/store";
import { Button } from "@/ui/button";
import { DialogDescription, DialogHeader, DialogTitle } from "@/ui/dialog";
import { Input } from "@/ui/input";
import { Label } from "@/ui/label";
import { Spinner } from "@/ui/spinner";

import { NetworkAccessQuestion, networkMergeNotice, useAccessPreset } from "./AccessChoice";
import { NetworkJoinQuestion, type NetworkJoinTarget } from "./JoinNetworkDialog";

function hostAddress(env: EnvironmentState): string | null {
  return normalizeHostUrl(env.welcome?.host.address ?? env.address ?? env.url ?? "")?.httpBaseUrl ?? null;
}

type Stage =
  | { kind: "form" }
  | {
      kind: "question";
      newHost: SavedHost;
      target: NetworkJoinTarget;
      sides: { first: string; second: string };
    };

export function JoinCodeDialog({
  localEnv,
  tailnet,
  onClose,
  onChanged,
}: {
  localEnv: EnvironmentState | null;
  tailnet: string | null;
  onClose: () => void;
  onChanged: () => void;
}) {
  const [remoteHost, setRemoteHost] = useState("");
  const [remoteCode, setRemoteCode] = useState("");
  const [remoteError, setRemoteError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [stage, setStage] = useState<Stage>({ kind: "form" });
  const environments = useAppStore((state) => state.environments);
  const localControlled = useAccessOf(localEnv?.id ?? "") === "controlled";
  const selfLabel = deviceNameFromUserAgent(navigator.userAgent);

  const normalizedRemote = normalizeHostUrl(remoteHost, tailnet);
  const {
    access: desktopAccess,
    headless: desktopHeadless,
    chooseAccess: chooseDesktopAccess,
  } = useAccessPreset({
    address: localEnv !== null && stage.kind === "form" ? (normalizedRemote?.httpBaseUrl ?? null) : null,
  });
  const showDesktopQuestion =
    localEnv !== null && ((localEnv.peers.length ?? 0) > 0 || desktopHeadless);

  const canConnect =
    !busy &&
    normalizedRemote !== null &&
    isCompleteCode(remoteCode) &&
    !(localEnv !== null && localControlled);

  const targetEnv =
    localEnv !== null && normalizedRemote !== null
      ? Object.values(environments).find((env) => {
          if (env.id === localEnv.id) return false;
          if (normalizeHostUrl(env.welcome?.host.address ?? env.address ?? "")?.displayHost === normalizedRemote.displayHost) {
            return true;
          }
          try {
            return displayHostAddress(env.url) === normalizedRemote.displayHost;
          } catch {
            return false;
          }
        })
      : undefined;
  const desktopMerge =
    localEnv !== null && targetEnv !== undefined
      ? networkMergeNotice(environments, localEnv.id, targetEnv.id)
      : null;

  const handleRemoteHostChange = (value: string) => {
    setRemoteError(null);
    const parsed = readHostedPairingParams(value);
    if (parsed) {
      setRemoteHost(parsed.host);
      if (parsed.code) setRemoteCode(parsed.code);
      return;
    }
    setRemoteHost(value);
  };

  const scheduleChanged = () => {
    window.setTimeout(onChanged, 600);
  };

  const linkDesktop = async (host: NonNullable<typeof normalizedRemote>) => {
    if (localEnv === null) return;
    try {
      const access = showDesktopQuestion ? desktopAccess : "full";
      const summary = await api.linkPeer(host.httpBaseUrl, remoteCode, access, localEnv.id);
      useHosts.getState().undismissPeer(summary.hostId);
      onClose();
      const connected = await connectDiscoveredPeer(summary.hostId, localEnv.id, true);
      if (connected) toast.success(`Connected to ${summary.hostName}`);
      else {
        toast.warning(`Joined with ${summary.hostName}`, {
          description: "Could not open a direct connection from this window yet.",
        });
      }
      scheduleChanged();
    } catch (err) {
      setRemoteError(messageOf(err));
    }
  };

  const pairBrowser = async (host: NonNullable<typeof normalizedRemote>) => {
    const outcome = await pair(host.wsUrl, remoteCode, selfLabel);
    if (!outcome.ok) {
      setRemoteError(outcome.message);
      return;
    }
    const before = useAppStore.getState().environments;
    const existing = Object.values(before).filter(
      (env) => env.id !== outcome.host.id && env.status === "open",
    );
    const inNetwork = existing.some((env) => env.peers.some((peer) => peer.hostId === outcome.host.id));
    useHosts.getState().addHost(outcome.host);
    useHosts.getState().pairedByHand(outcome.host.id);
    connectSavedHost(outcome.host);
    scheduleChanged();
    if (existing.length === 0 || inNetwork) {
      onClose();
      toast.success(`Connected to ${outcome.host.name}`);
      return;
    }

    const newHeadless = (await hostIsHeadless(host.httpBaseUrl)) === true;
    const primary = useAppStore.getState().primaryHostId;
    const everyKnownHeadless = existing.every(
      (env) => isHeadless(env.welcome?.host),
    );
    const knownHeadless =
      everyKnownHeadless && !newHeadless
        ? (existing.find((env) => env.id === primary) ?? existing[0])
        : undefined;
    const anchor = existing.find((env) => env.id === primary) ?? existing[0]!;
    const target: NetworkJoinTarget =
      knownHeadless !== undefined
        ? {
            hostId: knownHeadless.id,
            anchorId: outcome.host.id,
            name: knownHeadless.name,
            address: hostAddress(knownHeadless),
            initialHeadless: true,
          }
        : {
            hostId: outcome.host.id,
            name: outcome.host.name,
            address: host.httpBaseUrl,
            initialHeadless: newHeadless,
          };
    setStage({
      kind: "question",
      newHost: outcome.host,
      target,
      sides:
        knownHeadless !== undefined
          ? { first: knownHeadless.id, second: outcome.host.id }
          : { first: anchor.id, second: outcome.host.id },
    });
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!canConnect || normalizedRemote === null || busy) return;
    setBusy(true);
    setRemoteError(null);
    const run = localEnv !== null ? linkDesktop(normalizedRemote) : pairBrowser(normalizedRemote);
    void run
      .catch((err: unknown) => setRemoteError(messageOf(err)))
      .finally(() => setBusy(false));
  };

  if (stage.kind === "question") {
    return (
      <NetworkJoinQuestion
        key={stage.target.hostId}
        target={stage.target}
        mergeSides={stage.sides}
        onClose={onClose}
        onWaiting={onChanged}
        onJoined={() => {
          toast.success(`Added ${stage.target.name} to your network`);
          onClose();
        }}
      />
    );
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle>Join with a code</DialogTitle>
        <DialogDescription>
          On the other computer, open Settings → Devices → Add a device. On a server, run{" "}
          <code className="rounded bg-muted px-1 font-mono text-foreground">m4code-server pair</code>. Then enter its
          name and code here.
        </DialogDescription>
      </DialogHeader>
      <form onSubmit={submit} className="flex flex-col gap-3">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="join-host">Machine name</Label>
          <Input
            id="join-host"
            value={remoteHost}
            onChange={(event) => handleRemoteHostChange(event.target.value)}
            placeholder={tailnet ? "buzzard" : "buzzard.your-tailnet.ts.net"}
            autoCapitalize="none"
            autoCorrect="off"
            autoFocus
            spellCheck={false}
          />
          <p className="min-h-4 truncate text-[12.5px] text-subtle-foreground">
            {normalizedRemote ? (
              <>
                Connects to <span className="font-mono">{normalizedRemote.displayHost}</span>
              </>
            ) : remoteHost.trim() ? (
              tailnet ? "Use the computer’s name." : "Use its full .ts.net name or its 100.x address."
            ) : (
              "Enter the computer’s name."
            )}
          </p>
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="join-code">Pairing code</Label>
          <Input
            id="join-code"
            value={remoteCode}
            onChange={(event) => setRemoteCode(normalizeCode(event.target.value))}
            placeholder="000000"
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={6}
            className="h-10 text-center font-mono text-lg tracking-[0.35em]"
          />
        </div>
        {localEnv !== null && (
          <>
            {showDesktopQuestion && (
              <NetworkAccessQuestion
                legend={`Can ${remoteHost.trim() || "it"} control your other computers?`}
                value={desktopAccess}
                onChange={chooseDesktopAccess}
                disabled={busy || localControlled}
              />
            )}
            {localControlled && (
              <p className="text-[13px] leading-relaxed text-destructive">
                This computer is Controlled only. Add devices from one with Full access.
              </p>
            )}
            {showDesktopQuestion && desktopMerge !== null && (
              <p className="rounded-lg bg-card px-3 py-2 text-[13px] leading-relaxed text-muted-foreground">
                {desktopMerge}
              </p>
            )}
          </>
        )}
        <Button type="submit" disabled={!canConnect} className="gap-1.5">
          {busy ? <Spinner className="size-[15px]" /> : <Link2 className="size-[15px]" />}
          Join
        </Button>
        {remoteError !== null && (
          <p role="alert" className="flex items-start gap-1.5 text-xs text-destructive">
            <TriangleAlert aria-hidden className="mt-0.5 size-[15px] shrink-0" />
            <span>{remoteError}</span>
          </p>
        )}
      </form>
    </>
  );
}
