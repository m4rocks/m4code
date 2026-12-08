import { useQuery } from "@tanstack/react-query";
import { KeyRound, Smartphone } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";

import type { Pairing } from "@/protocol/Pairing";
import { api } from "@/runtime/api";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";

import { SettingRow, SettingsSection } from "./rows";
import { formatPairCode, momentLabel, remainingLabel } from "./settings.logic";

/**
 * Settings → Devices: the clients paired with this host, a new pairing code, and the address to reach this host
 * at. Revoking cuts a device off on its next request; this window is never revoked from itself.
 */
export function DevicesSection() {
  const devices = useQuery({ queryKey: ["devices"], queryFn: () => api.devices() });
  const [pairing, setPairing] = useState<Pairing | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const pairingActive = pairing !== null;
  useEffect(() => {
    if (!pairingActive) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [pairingActive]);

  const pair = () => {
    setBusy("pair");
    void api
      .pairDevice()
      .then((answer) => {
        setPairing(answer);
        setNow(Date.now());
      })
      .catch((error: unknown) => {
        toast.error("Cannot start a pairing", { description: String(error) });
      })
      .finally(() => setBusy(null));
  };

  const revoke = (id: string, name: string) => {
    setBusy(id);
    void api
      .revokeDevice(id)
      .then(() => devices.refetch())
      .catch((error: unknown) => {
        toast.error(`Cannot revoke ${name}`, { description: String(error) });
      })
      .finally(() => setBusy(null));
  };

  return (
    <div>
      <SettingsSection
        title="Paired devices"
        footnote="A device keeps working until it is revoked; the host answers with the list above."
      >
        {devices.isPending ? (
          <SettingRow label="Reading the paired devices…" />
        ) : devices.isError ? (
          <SettingRow label="Cannot read the paired devices" description={String(devices.error)} />
        ) : devices.data.length === 0 ? (
          <SettingRow label="No device has paired yet" />
        ) : (
          devices.data.map((device) => (
            <SettingRow
              key={device.id}
              label={
                <span className="flex items-center gap-2">
                  <Smartphone className="size-3.5 text-subtle-foreground" aria-hidden />
                  {device.name}
                  {device.current ? <Badge variant="secondary">this device</Badge> : null}
                </span>
              }
              description={
                <span className="flex flex-col gap-0.5">
                  <span>{device.scopes.length === 0 ? "no scopes" : device.scopes.join(", ")}</span>
                  <span>
                    paired {momentLabel(device.pairedAt)} ·{" "}
                    {device.lastSeenAt === null
                      ? "never seen"
                      : `last seen ${momentLabel(device.lastSeenAt)}`}
                  </span>
                </span>
              }
              control={
                device.current ? null : (
                  <Button
                    size="xs"
                    variant="ghost"
                    className="text-destructive"
                    disabled={busy === device.id}
                    onClick={() => revoke(device.id, device.name)}
                  >
                    Revoke
                  </Button>
                )
              }
            />
          ))
        )}
      </SettingsSection>

      <SettingsSection
        title="Pair a device"
        footnote="Open this host's address on the other device and enter the code there. Codes are good for a few minutes."
      >
        <SettingRow
          label="Pairing code"
          description="Shown once; generating another replaces it."
          control={
            <Button size="sm" variant="secondary" disabled={busy === "pair"} onClick={pair}>
              <KeyRound />
              Pair a device
            </Button>
          }
        />
        {pairing === null ? null : (
          <div className="flex flex-col gap-3 px-3 py-3">
            <div className="flex items-baseline gap-3">
              <span className="font-mono text-2xl tracking-[0.2em] text-foreground">
                {formatPairCode(pairing.code)}
              </span>
              <span className="text-xs text-muted-foreground">
                {remainingLabel(pairing.expiresAt, now)}
              </span>
            </div>
            <div className="flex items-center gap-2">
              <code className="min-w-0 flex-1 truncate rounded-md border border-border/60 bg-muted px-2 py-1 font-mono text-xs">
                {pairing.url}
              </code>
              <Button
                size="xs"
                variant="ghost"
                onClick={() => {
                  void navigator.clipboard.writeText(pairing.url).then(
                    () => toast.success("Address copied"),
                    () => toast.error("Cannot copy on this device"),
                  );
                }}
              >
                Copy
              </Button>
            </div>
          </div>
        )}
      </SettingsSection>
    </div>
  );
}
