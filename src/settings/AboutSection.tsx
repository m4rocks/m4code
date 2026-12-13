import { usePlatform } from "@/platform/usePlatform";
import { useAppStore } from "@/runtime/store";

import { SettingRow, SettingsSection } from "./rows";

/** Settings → About: the selected host, from `host.hello`, and the client running it. */
export function AboutSection({ hostId }: { hostId?: string | null } = {}) {
  const welcome = useAppStore((state) =>
    hostId && state.environments[hostId] ? state.environments[hostId].welcome : state.welcome,
  );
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
      <SettingsSection title="This host">
        <SettingRow label="Name" control={<span className="min-w-0 break-all text-sm">{host.hostName}</span>} />
        {host.address ? (
          <SettingRow label="Address" control={<span className="min-w-0 break-all font-mono text-xs">{host.address}</span>} />
        ) : null}
        <SettingRow
          label="Version"
          control={<span className="min-w-0 break-all font-mono text-xs">{host.version}</span>}
        />
        <SettingRow
          label="Protocol"
          control={<span className="font-mono text-xs">v{host.protocolVersion}</span>}
        />
        <SettingRow
          label="Environment"
          control={<span className="min-w-0 break-all font-mono text-xs">{host.environmentId}</span>}
        />
        <SettingRow label="Home" control={<span className="min-w-0 break-all font-mono text-xs">{welcome.home}</span>} />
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
