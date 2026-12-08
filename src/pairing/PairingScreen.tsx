import { KeyRound, LoaderCircle, TriangleAlert } from "lucide-react";
import { useState, type FormEvent } from "react";

import { Button } from "@/ui/button";
import { Input } from "@/ui/input";
import { Label } from "@/ui/label";

import { deviceNameFromUserAgent, isCompleteCode, normalizeCode, pair } from "./pairing";

interface Props {
  /** The host's socket URL, which is also where `POST /pair` lives. */
  url: string;
  onPaired: () => void;
}

/**
 * What a browser shows while the host refuses its socket for want of a token: the code the host puts on screen,
 * a name to tell this browser apart from the others in Settings → Devices, and the reason when it is refused.
 */
export function PairingScreen({ url, onPaired }: Props) {
  const [code, setCode] = useState("");
  const [name, setName] = useState(() => deviceNameFromUserAgent(navigator.userAgent));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (busy || !isCompleteCode(code)) return;
    setBusy(true);
    setError(null);
    void pair(url, code, name).then((outcome) => {
      setBusy(false);
      if (outcome.ok) {
        onPaired();
        return;
      }
      setError(outcome.message);
    });
  };

  return (
    <div className="flex h-full items-center justify-center bg-window p-6">
      <form
        onSubmit={submit}
        className="flex w-full max-w-sm flex-col gap-4 rounded-lg border border-border bg-card p-6 shadow-sm"
      >
        <div className="flex items-center gap-2">
          <KeyRound aria-hidden className="size-4 text-muted-foreground" />
          <h1 className="font-serif text-lg text-foreground">Pair this browser</h1>
        </div>
        <p className="text-sm text-muted-foreground">
          On the host, open Settings → Devices and start pairing. Type the six-digit code it shows here.
        </p>

        <div className="flex flex-col gap-2">
          <Label htmlFor="pairing-code">Pairing code</Label>
          <Input
            id="pairing-code"
            value={code}
            onChange={(event) => setCode(normalizeCode(event.target.value))}
            inputMode="numeric"
            autoComplete="one-time-code"
            autoFocus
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
            How this browser is listed on the host. You can revoke it there at any time.
          </p>
        </div>

        {error === null ? null : (
          <p id="pairing-error" role="alert" className="flex items-start gap-2 text-sm text-destructive">
            <TriangleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0" />
            {error}
          </p>
        )}

        <Button type="submit" disabled={busy || !isCompleteCode(code)}>
          {busy ? <LoaderCircle aria-hidden className="animate-spin" /> : null}
          Pair
        </Button>
      </form>
    </div>
  );
}
