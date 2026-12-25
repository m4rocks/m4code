import { usePlatform } from "@/platform/usePlatform";
import { useAppStore } from "@/runtime/store";

import { SettingRow, SettingsSection } from "./rows";
import { clientRunningAs } from "./settings.logic";
import { AppUpdatesSection } from "./updates";

/** Settings → About: m4code's own updates and host details for the selected desktop, plus the client running it. */
export function AboutSection({ hostId }: { hostId?: string | null } = {}) {
  const primaryHostId = useAppStore((state) => state.primaryHostId);
  const targetHostId = hostId ?? primaryHostId;
  const env = useAppStore((state) => (targetHostId ? state.environments[targetHostId] : undefined));
  const fallbackWelcome = useAppStore((state) => (targetHostId === null ? state.welcome : null));
  const welcome = env !== undefined ? env.welcome : fallbackWelcome;
  const platform = usePlatform();
  const host = welcome?.host ?? null;

  return (
    <div>
      {targetHostId !== null && welcome !== null ? <AppUpdatesSection hostId={targetHostId} /> : null}
      <SettingsSection title="This host">
        {host === null || welcome === null ? (
          <SettingRow label="Waiting for the host's first frame" />
        ) : (
          <>
            <SettingRow label="Name" control={<span className="min-w-0 break-all text-sm">{host.hostName}</span>} />
            {(
              [
                ["Address", host.address],
                ["Version", host.version],
                ["Protocol", `v${host.protocolVersion}`],
                ["Environment", host.environmentId],
                ["Home", welcome.home],
              ] as const
            ).map(([label, value]) =>
              // A host with no address of its own leaves that row out.
              label !== "Address" || value ? (
                <SettingRow key={label} label={label} control={<span className="min-w-0 break-all font-mono text-xs">{value}</span>} />
              ) : null,
            )}
            <SettingRow
              label="Pairing"
              description="Whether this host lets another device pair with it."
              control={<span className="text-sm">{host.pairingOpen ? "Open" : "Closed"}</span>}
            />
          </>
        )}
      </SettingsSection>

      {platform === null ? null : (
        <SettingsSection title="This client">
          <SettingRow
            label="Running as"
            control={<span className="text-sm">{clientRunningAs(platform, navigator.userAgent)}</span>}
          />
        </SettingsSection>
      )}
    </div>
  );
}
