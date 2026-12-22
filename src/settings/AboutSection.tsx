import { usePlatform } from "@/platform/usePlatform";
import { useAppStore } from "@/runtime/store";

import { SettingRow, SettingsSection } from "./rows";
import { AppUpdatesSection } from "./updates";

/** Settings → About: m4code's own updates, this host from `host.hello`, and the client running it. */
export function AboutSection() {
  const welcome = useAppStore((state) => state.welcome);
  const primary = useAppStore((state) => state.primaryHostId);
  const platform = usePlatform();

  if (welcome === null) {
    return (
      <SettingsSection title="This host">
        <SettingRow label="Waiting for the host's first frame" />
      </SettingsSection>
    );
  }

  const host = welcome.host;

  return (
    <div>
      {primary === null ? null : <AppUpdatesSection hostId={primary} />}
      <SettingsSection title="This host">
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
      </SettingsSection>

      {platform === null ? null : (
        <SettingsSection title="This client">
          <SettingRow
            label="Running as"
            control={
              <span className="text-sm">
                {platform.platformName} {platform.kind}
              </span>
            }
          />
        </SettingsSection>
      )}
    </div>
  );
}
