import { Laptop, Link2, Monitor, Pencil, QrCode, TriangleAlert } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";

import { useNarrow } from "@/hooks/useMediaQuery";
import {
  machineLabel,
  normalizeHostUrl,
  pageCanReach,
  readHostedPairingParams,
  savedHostToken,
  tailnetOf,
  type SavedHost,
} from "@/runtime/hosts";
import { Button } from "@/ui/button";
import { Input } from "@/ui/input";
import { Label } from "@/ui/label";
import { Spinner } from "@/ui/spinner";

import { deviceNameFromUserAgent, isCompleteCode, normalizeCode, pair } from "./pairing";

interface Props {
  /** Pre-filled host URL when re-pairing an existing desktop; omitted on the initial hosted web gate. */
  url?: string | null;
  /** Other saved desktops the user can switch to instead of pairing a new one. */
  savedHosts?: readonly SavedHost[];
  onSelectSaved?: (id: string) => void;
  onPaired: (host: SavedHost) => void;
}

/**
 * The web/mobile gate and pairing screen: opened from a scanned pairing link it pairs at once; otherwise guides
 * scanning the desktop's QR code or entering its Tailscale machine name and six-digit code.
 */
export function PairingScreen({ url = null, savedHosts = [], onSelectSaved, onPaired }: Props) {
  const narrow = useNarrow();
  const [initialParams] = useState(() => readHostedPairingParams());
  // The tailnet of any desktop this page already knows, so a bare machine name is enough to type and to show.
  const tailnet =
    [...savedHosts.map((host) => host.url), url, initialParams?.host].map((address) => tailnetOf(address)).find(Boolean) ??
    null;
  const [hostInput, setHostInput] = useState(() => {
    const address = url ?? initialParams?.host;
    return address ? (tailnet ? machineLabel(address) : (normalizeHostUrl(address)?.displayHost ?? address)) : "";
  });
  const [code, setCode] = useState(() => initialParams?.code ?? "");
  const [name, setName] = useState(() => deviceNameFromUserAgent(navigator.userAgent));
  const [editingName, setEditingName] = useState(false);
  // A scanned pairing link carries everything, so it pairs at once instead of asking for a tap. Links only ever name
  // an HTTPS host, which this HTTPS page may reach.
  const [linkTarget] = useState(() => {
    if (url !== null || initialParams === null || !isCompleteCode(initialParams.code)) return null;
    const target = normalizeHostUrl(initialParams.host);
    return target?.httpBaseUrl.startsWith("https://") ? target : null;
  });
  const autoPaired = useRef(false);
  const [autoPairing, setAutoPairing] = useState(linkTarget !== null);
  const [busy, setBusy] = useState(linkTarget !== null);
  const [error, setError] = useState<string | null>(null);

  // Strip `?host=` / `?code=` from the address bar once read so a pairing code does not sit in browser history.
  useEffect(() => {
    if (initialParams === null) return;
    try {
      const current = new URL(location.href);
      if (!current.searchParams.has("host") && !current.searchParams.has("code")) return;
      current.searchParams.delete("host");
      current.searchParams.delete("code");
      const search = current.searchParams.toString();
      history.replaceState(null, "", `${current.pathname}${search ? `?${search}` : ""}${current.hash}`);
    } catch {
      // Non-browser environment or restricted history.
    }
  }, [initialParams]);

  const handleHostChange = (value: string) => {
    // Allow pasting a full pairing URL (`m4code://pair?host=...&code=...` or `https://.../?host=...&code=...`).
    const parsed = readHostedPairingParams(value);
    if (parsed !== null) {
      setHostInput(parsed.host);
      if (parsed.code) setCode(parsed.code);
      return;
    }
    setHostInput(value);
  };

  const normalized = normalizeHostUrl(hostInput, tailnet);
  const hostTrimmed = hostInput.trim();
  const nonTailscaleInput = hostTrimmed.length > 0 && normalized === null;
  const mixedContentBlocked = normalized !== null && !pageCanReach(normalized.wsUrl);
  const canSubmit = !busy && normalized !== null && !mixedContentBlocked && isCompleteCode(code);

  const run = (target: NonNullable<typeof normalized>) =>
    void pair(target.wsUrl, code, name, savedHostToken(target.wsUrl)).then((outcome) => {
      setBusy(false);
      setAutoPairing(false);
      if (outcome.ok) {
        onPaired({
          id: outcome.environmentId ?? target.wsUrl,
          name: outcome.hostName ?? machineLabel(target.displayHost),
          url: target.wsUrl,
          token: outcome.token,
        });
        return;
      }
      setError(outcome.message);
    });

  useEffect(() => {
    if (linkTarget === null || autoPaired.current) return;
    autoPaired.current = true;
    run(linkTarget);
    // Once, for the link the page opened with.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [linkTarget]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!canSubmit || normalized === null) return;
    setBusy(true);
    setError(null);
    run(normalized);
  };

  if (linkTarget !== null && autoPairing) {
    return (
      <div className="flex h-full items-center justify-center bg-background p-6 pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]">
        <div className="flex w-full max-w-sm flex-col items-center gap-3 text-center">
          <div className="grid size-11 place-items-center rounded-xl border border-border bg-card">
            <Spinner className="size-5 text-foreground" />
          </div>
          <h1 className="text-base font-medium tracking-tight text-foreground">
            Connecting to {machineLabel(linkTarget.displayHost)}
          </h1>
          <p className="text-sm text-muted-foreground">
            Finishing pairing with your desktop…
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full overflow-y-auto bg-background px-5 py-8 pt-[max(2rem,env(safe-area-inset-top))] pb-[max(2rem,env(safe-area-inset-bottom))]">
      <form onSubmit={submit} className="m-auto flex w-full max-w-sm flex-col gap-5">
        <div className="flex flex-col gap-2">
          <div className="grid size-10 place-items-center rounded-xl border border-border bg-card text-foreground">
            <Laptop aria-hidden className="size-5" />
          </div>
          <h1 className="text-xl font-semibold tracking-tight text-foreground">Connect to a desktop</h1>
          <p className="text-sm leading-relaxed text-muted-foreground">
            Pair this device with a computer running m4code over Tailscale.
          </p>
        </div>

        <div className="flex items-start gap-3 rounded-xl border border-border bg-card/60 p-3.5">
          <div className="mt-0.5 grid size-8 shrink-0 place-items-center rounded-lg bg-muted text-foreground">
            <QrCode aria-hidden className="size-4" />
          </div>
          <div className="min-w-0 text-[13px] leading-relaxed text-muted-foreground">
            <p className="font-medium text-foreground">Scan from your desktop</p>
            <p className="mt-0.5">
              Open <span className="text-foreground">Settings → Devices → Pair a device</span> and point your camera
              at the QR code.
            </p>
          </div>
        </div>

        <div className="flex items-center gap-3 text-xs text-subtle-foreground">
          <span className="h-px flex-1 bg-border" aria-hidden />
          <span>or enter manually</span>
          <span className="h-px flex-1 bg-border" aria-hidden />
        </div>

        <div className="flex flex-col gap-3.5">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="pairing-host">Machine name</Label>
            <Input
              id="pairing-host"
              value={hostInput}
              onChange={(event) => handleHostChange(event.target.value)}
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              autoFocus={!narrow && !hostInput}
              placeholder={tailnet ? "buzzard" : "buzzard.your-tailnet.ts.net"}
              className="font-mono text-[13px]"
            />
            {nonTailscaleInput ? (
              <p className="text-xs text-destructive">
                Remote devices must be on Tailscale (<code className="font-mono">*.ts.net</code> or{" "}
                <code className="font-mono">100.64.x.x</code>).
              </p>
            ) : mixedContentBlocked ? (
              <p className="text-xs text-warning">
                Browsers block plain <code className="font-mono">http://</code> from an HTTPS page. Use your
                desktop&apos;s <code className="font-mono">*.ts.net</code> Tailscale HTTPS name instead.
              </p>
            ) : normalized ? (
              <p className="truncate text-xs text-subtle-foreground">
                Connects to <span className="font-mono text-muted-foreground">{machineLabel(normalized.displayHost)}</span>
              </p>
            ) : (
              <p className="text-xs text-subtle-foreground">
                Its Tailscale name, or paste a pairing link.
              </p>
            )}
          </div>

          <div className="flex flex-col gap-1.5">
            <Label htmlFor="pairing-code">Pairing code</Label>
            <Input
              id="pairing-code"
              value={code}
              onChange={(event) => setCode(normalizeCode(event.target.value))}
              inputMode="numeric"
              autoComplete="one-time-code"
              autoFocus={!narrow && Boolean(hostInput)}
              maxLength={6}
              placeholder="000000"
              aria-invalid={error !== null}
              aria-describedby={error === null ? undefined : "pairing-error"}
              className="h-11 text-center font-mono text-xl tracking-[0.35em]"
            />
          </div>

          {editingName ? (
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="pairing-name">Device name</Label>
              <Input
                id="pairing-name"
                value={name}
                onChange={(event) => setName(event.target.value)}
                maxLength={60}
                aria-describedby="pairing-name-hint"
              />
              <p id="pairing-name-hint" className="text-xs text-subtle-foreground">
                How this browser appears in Settings → Devices.
              </p>
            </div>
          ) : (
            <div className="flex items-center justify-between gap-2 text-xs text-subtle-foreground">
              <span className="truncate">
                Joining as <span className="text-muted-foreground">{name}</span>
              </span>
              <button
                type="button"
                onClick={() => setEditingName(true)}
                className="inline-flex shrink-0 items-center gap-1 rounded px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-row-hover hover:text-foreground"
              >
                <Pencil aria-hidden className="size-3" />
                Rename
              </button>
            </div>
          )}
        </div>

        {error === null ? null : (
          <p id="pairing-error" role="alert" className="flex items-start gap-2 rounded-lg border border-destructive-subtle-border bg-destructive-subtle px-3 py-2.5 text-sm text-destructive">
            <TriangleAlert aria-hidden className="mt-0.5 size-[15px] shrink-0" />
            <span>{error}</span>
          </p>
        )}

        <Button type="submit" disabled={!canSubmit} className="h-10 w-full gap-1.5">
          {busy ? <Spinner className="size-[15px]" /> : <Link2 aria-hidden className="size-[15px]" />}
          Connect
        </Button>

        {savedHosts.length > 0 && onSelectSaved ? (
          <div className="flex flex-col gap-2 border-t border-border pt-4">
            <span className="text-xs font-medium text-subtle-foreground">Saved desktops</span>
            {savedHosts.map((host) => (
              <Button
                key={host.id}
                type="button"
                variant="outline"
                size="sm"
                onClick={() => onSelectSaved(host.id)}
                className="justify-start gap-2 text-xs"
              >
                <Monitor aria-hidden className="size-[15px] text-muted-foreground" />
                <span className="truncate">{host.name}</span>
                {machineLabel(host.url) === host.name ? null : (
                  <span className="ml-auto truncate font-mono text-[12px] text-subtle-foreground">
                    {machineLabel(host.url)}
                  </span>
                )}
              </Button>
            ))}
          </div>
        ) : null}
      </form>
    </div>
  );
}
