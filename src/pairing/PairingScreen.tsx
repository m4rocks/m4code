import { KeyRound, Monitor, TriangleAlert } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";

import {
  displayHostAddress,
  isLoopbackHost,
  normalizeHostUrl,
  readHostedPairingParams,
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
 * The web gate and pairing screen: enter a desktop host's Tailnet address (e.g. `100.64.0.5:8734` or
 * `my-mac.tailnet.ts.net`) and the six-digit pairing code from that desktop's Settings → Devices.
 */
export function PairingScreen({ url = null, savedHosts = [], onSelectSaved, onPaired }: Props) {
  const [initialParams] = useState(() => readHostedPairingParams());
  const [hostInput, setHostInput] = useState(() =>
    url ? displayHostAddress(url) : (initialParams?.host ?? ""),
  );
  const [code, setCode] = useState(() => initialParams?.code ?? "");
  const [name, setName] = useState(() => deviceNameFromUserAgent(navigator.userAgent));
  const [busy, setBusy] = useState(false);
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

  const normalized = normalizeHostUrl(hostInput);
  const hostTrimmed = hostInput.trim();
  const nonTailscaleInput = hostTrimmed.length > 0 && normalized === null;
  const mixedContentBlocked =
    typeof location !== "undefined" &&
    location.protocol === "https:" &&
    normalized !== null &&
    normalized.httpBaseUrl.startsWith("http://") &&
    !isLoopbackHost(new URL(normalized.httpBaseUrl).hostname);
  const canSubmit = !busy && normalized !== null && !mixedContentBlocked && isCompleteCode(code);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!canSubmit || normalized === null) return;
    setBusy(true);
    setError(null);
    void pair(normalized.wsUrl, code, name).then((outcome) => {
      setBusy(false);
      if (outcome.ok) {
        onPaired({
          id: outcome.environmentId ?? normalized.wsUrl,
          name: outcome.hostName ?? normalized.displayHost,
          url: normalized.wsUrl,
          token: outcome.token,
        });
        return;
      }
      setError(outcome.message);
    });
  };

  return (
    <div className="flex h-full items-center justify-center bg-window p-6">
      <form onSubmit={submit} className="flex w-full max-w-sm flex-col gap-4 p-6">
        <div className="flex items-center gap-2">
          <KeyRound aria-hidden className="size-[17px] text-muted-foreground" />
          <h1 className="text-base font-medium tracking-tight text-foreground">Connect to a desktop</h1>
        </div>
        <p className="text-sm text-muted-foreground">
          Enter your desktop&apos;s Tailnet address, open Settings → Devices on that machine, and type the six-digit
          pairing code it shows.
        </p>

        <div className="flex flex-col gap-2">
          <Label htmlFor="pairing-host">Desktop address</Label>
          <Input
            id="pairing-host"
            value={hostInput}
            onChange={(event) => handleHostChange(event.target.value)}
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            autoFocus={!hostInput}
            placeholder="my-mac.tailnet.ts.net:8734"
            className="font-mono text-xs"
          />
          {nonTailscaleInput ? (
            <p className="text-xs text-destructive">
              Remote devices must be on a Tailscale network (<code className="font-mono">*.ts.net</code> or{" "}
              <code className="font-mono">100.64.x.x</code>).
            </p>
          ) : mixedContentBlocked ? (
            <p className="text-xs text-amber-500">
              Browsers block plain <code className="font-mono">http://</code> from an HTTPS page. Use your desktop&apos;s{" "}
              <code className="font-mono">*.ts.net:8734</code> Tailscale HTTPS address instead.
            </p>
          ) : null}
        </div>

        <div className="flex flex-col gap-2">
          <Label htmlFor="pairing-code">Pairing code</Label>
          <Input
            id="pairing-code"
            value={code}
            onChange={(event) => setCode(normalizeCode(event.target.value))}
            inputMode="numeric"
            autoComplete="one-time-code"
            autoFocus={Boolean(hostInput)}
            maxLength={6}
            placeholder="000000"
            aria-invalid={error !== null}
            aria-describedby={error === null ? undefined : "pairing-error"}
            className="font-mono text-lg tracking-[0.35em]"
          />
        </div>

        <div className="flex flex-col gap-2">
          <Label htmlFor="pairing-name">Device name</Label>
          <Input
            id="pairing-name"
            value={name}
            onChange={(event) => setName(event.target.value)}
            maxLength={60}
            aria-describedby="pairing-name-hint"
          />
          <p id="pairing-name-hint" className="text-xs text-subtle-foreground">
            How this browser is listed on the desktop. You can revoke it there at any time.
          </p>
        </div>

        {error === null ? null : (
          <p id="pairing-error" role="alert" className="flex items-start gap-2 text-sm text-destructive">
            <TriangleAlert aria-hidden className="mt-0.5 size-[15px] shrink-0" />
            {error}
          </p>
        )}

        <Button type="submit" disabled={!canSubmit}>
          {busy ? <Spinner /> : null}
          Pair
        </Button>

        {savedHosts.length > 0 && onSelectSaved ? (
          <div className="mt-2 flex flex-col gap-1.5 border-t border-border pt-3">
            <span className="text-[12px] font-medium text-subtle-foreground uppercase">Saved desktops</span>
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
                <span className="ml-auto truncate font-mono text-[12px] text-subtle-foreground">
                  {displayHostAddress(host.url)}
                </span>
              </Button>
            ))}
          </div>
        ) : null}
      </form>
    </div>
  );
}
