import { LoadingRows } from "@/ui/loading-rows";
import { ArrowLeft, Check, ChevronDown, LogOut, X } from "lucide-react";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState, type ComponentProps } from "react";
import { toast } from "sonner";

import { HarnessLogo } from "@/components/HarnessLogo";
import type { HarnessTerminalAction } from "@/components/HarnessTerminalDialog";
import { usagePools } from "@/context/usage.logic";
import { messageOf } from "@/lib/errors";
import { HARNESSES, harnessLabel } from "@/lib/harness";
import { cn } from "@/lib/utils";
import type { Harness } from "@/protocol/Harness";
import type { HarnessConfig } from "@/protocol/HarnessConfig";
import type { HarnessUpdateState } from "@/protocol/UpdateState";
import type { JsonValue } from "@/protocol/serde_json/JsonValue";
import type { UsageWindow } from "@/protocol/UsageWindow";
import { useAppStore } from "@/runtime/store";
import { Button } from "@/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/ui/popover";
import { Spinner } from "@/ui/spinner";
import { Switch } from "@/ui/switch";

import { HarnessActionButton, HarnessTerminal } from "./HarnessAction";
import { HarnessModelsPicker } from "./HarnessModelsPicker";
import {
  delegationPath,
  delegationView,
  modelsDetail,
  modelsValue,
  pickedNames,
  statusLine,
  toggledHarnesses,
} from "./harness.logic";
import { readHarness, refreshHarnesses, signOutHarness, writeHarness } from "./harnessApi";
import { HarnessActionControl } from "../HarnessUpdateRows";
import {
  UPDATE_TONE_CLASS,
  isActiveHarnessUpdate,
  supportsHarnessUpdates,
  useFleetUpdates,
  usePendingActions,
  type FleetDeviceUpdate,
} from "../fleetUpdates";
import { ScopeBadge, SelectRow, SettingRow, SettingsSection, SwitchRow, TextRow } from "../rows";
import { settingFlag, usageGroupSetting } from "../settings.logic";
import { agentUpdate, CheckUpdatesButton, checkUpdates, useUpdateReport } from "../updates";

/** A harness's mark and name, as its row and its page's heading show them. */
function HarnessName({ harness, name, enabled }: { harness: Harness; name: string; enabled: boolean }) {
  return (
    <span className="flex items-center gap-2">
      <span className="flex w-5 shrink-0 justify-center">
        <HarnessLogo harness={harness} size={14} mono={!enabled} className={enabled ? "text-primary" : "text-subtle-foreground"} />
      </span>
      <span className={enabled ? "text-foreground" : "text-muted-foreground"}>{name}</span>
    </span>
  );
}

/** The version/status line under a harness row, coloured by how much the update state needs attention. */
function VersionLine({ version }: { version: ReturnType<typeof agentUpdate> }) {
  if (version.status === null) return null;
  return (
    <span
      className={cn(
        "block truncate tabular-nums",
        version.tone ? UPDATE_TONE_CLASS[version.tone] : "text-subtle-foreground",
      )}
      title={version.status}
    >
      {version.status}
    </span>
  );
}

// ---- the list -------------------------------------------------------------------------------------------------------

/** One harness's row: its mark and name, what it is doing, the models it offers, the way into its page and its switch. */
function HarnessRow({
  harness,
  config,
  error,
  name,
  canDisable,
  onOpen,
  onToggle,
  onRetry,
  onAction,
  version,
  fleetDevice,
  isBusy,
  run,
}: {
  harness: Harness;
  /** Missing while its settings load: the row is named, with nothing to flip yet. */
  config: HarnessConfig | undefined;
  error: unknown;
  name: string;
  canDisable: boolean;
  onOpen: () => void;
  onToggle: () => void;
  /** Ask the host to check this agent again now. */
  onRetry: () => void;
  onAction: (action: HarnessTerminalAction) => void;
  /** The last update check's answer for this harness, from `updates.tsx`. */
  version: ReturnType<typeof agentUpdate>;
  /** The fleet device for routing background update commands, when the host is reachable. */
  fleetDevice: FleetDeviceUpdate | undefined;
  isBusy: (key: string) => boolean;
  run: (key: string, fn: () => Promise<unknown>) => Promise<unknown>;
}) {
  const label = <HarnessName harness={harness} name={name} enabled={config?.enabled ?? false} />;
  if (config === undefined) {
    return (
      <SettingRow
        label={label}
        description={
          error ? (
            <span className="text-warning">Couldn't read settings: {messageOf(error)}</span>
          ) : (
            <LoadingRows label={`Loading ${name}…`} rows={1} />
          )
        }
        control={
          <>
            <Button variant="secondary" size="compact" disabled>
              Configure
            </Button>
            <Switch aria-label={`Enable ${name}`} checked={false} disabled />
          </>
        }
      />
    );
  }
  if (!config.enabled) return <SwitchRow label={label} name={`Enable ${name}`} checked={false} onChange={onToggle} />;
  const status = statusLine(config);
  const names = pickedNames(config);
  const { installed, authenticated, account } = config.setup;
  const signedOut = installed && authenticated === false;
  const accountSummary = !installed
    ? "Not installed on this machine"
    : signedOut
      ? "Not signed in"
      : authenticated
        ? account
          ? `Signed in · ${account}`
          : "Signed in"
        : null;
  const action = { harness, name, onAction };
  const live = version.live;
  const liveActive = fleetDevice !== undefined && live != null && isActiveHarnessUpdate(live);
  return (
    <SettingRow
      label={label}
      description={
        <>
          <span className={cn("block", status.warning ? "text-warning" : "text-muted-foreground")}>{status.text}</span>
          {accountSummary !== null ? (
            <span className={cn("block truncate", signedOut ? "text-warning" : "text-muted-foreground")}>{accountSummary}</span>
          ) : null}
          {config.delegation.on && names.length > 0 ? <span className="block truncate">{names.join(" · ")}</span> : null}
          {installed ? <VersionLine version={version} /> : null}
        </>
      }
      control={
        <>
          {!installed ? (
            <HarnessActionButton {...action} kind="install" />
          ) : signedOut ? (
            <HarnessActionButton {...action} kind="signIn" />
          ) : liveActive && fleetDevice !== undefined && live != null ? (
            <HarnessActionControl device={fleetDevice} harness={live} isBusy={isBusy} run={run} />
          ) : version.update?.command ? (
            <HarnessActionButton {...action} kind="update" title={`Runs ${version.update.command}`} disabled={version.checking} />
          ) : null}
          {(config.modelsError ?? null) !== null || config.problem !== null ? (
            <Button variant="ghost" size="compact" aria-label={`Try again for ${name}`} onClick={onRetry}>
              Try again
            </Button>
          ) : null}
          <Button variant="secondary" size="compact" aria-label={`Configure ${name}`} onClick={onOpen}>
            Configure
          </Button>
          <Switch
            aria-label={`Disable ${name}`}
            checked
            disabled={!canDisable}
            onCheckedChange={onToggle}
          />
        </>
      }
    />
  );
}

// ---- the detail -----------------------------------------------------------------------------------------------------

/** The models row: how many are on, and the picker that chooses them. */
function ModelsRow({
  config,
  name,
  hostId,
  onChanged,
  onRetry,
}: {
  config: HarnessConfig;
  name: string;
  hostId?: string | null;
  onChanged: () => void;
  onRetry: () => void;
}) {
  const [open, setOpen] = useState(false);
  const unavailable = config.problem !== null || config.models.length === 0;
  const modelsError = config.modelsError ?? null;
  const reason = modelsError === null ? "" : modelsError.endsWith(".") ? modelsError : `${modelsError}.`;
  return (
    <SettingRow
      label="Models"
      description={
        <>
          <span className="block">{modelsDetail(config)}</span>
          {config.checking === true ? (
            <span className="block text-muted-foreground">Checking {name}'s models…</span>
          ) : null}
          {modelsError !== null ? (
            <span className="block text-warning">
              {`Couldn't refresh ${name}'s models: ${reason}${config.models.length > 0 ? " Showing the last known list." : ""}`}
            </span>
          ) : null}
          {config.problem === null ? null : (
            <span className="block text-warning">
              Couldn't load {name}'s models: {config.problem}
            </span>
          )}
        </>
      }
      control={
        <>
          {modelsError !== null || config.problem !== null ? (
            <Button variant="ghost" size="compact" aria-label={`Try again for ${name}`} onClick={onRetry}>
              Try again
            </Button>
          ) : null}
          <Popover open={!unavailable && open} onOpenChange={setOpen}>
            <PopoverTrigger asChild>
              <Button
                variant="secondary"
                size="sm"
                disabled={unavailable}
                aria-label={`Choose ${name}'s models`}
                className="min-w-40 justify-between bg-card font-normal"
              >
                <span className="max-w-[200px] truncate">{modelsValue(config)}</span>
                <ChevronDown aria-hidden className="text-muted-foreground" />
              </Button>
            </PopoverTrigger>
            <PopoverContent align="end" className="w-[348px] max-w-[calc(100vw-2rem)] p-0">
              <HarnessModelsPicker
                harness={config.harness}
                name={name}
                picked={config.picked}
                hostId={hostId}
                onChanged={onChanged}
                checking={config.checking === true}
                modelsError={modelsError}
              />
            </PopoverContent>
          </Popover>
        </>
      }
    />
  );
}

/** One declared adapter action: a check or a cross, its refusal under the label, optional terms link, and status. */
function FeatureRow({ feature }: { feature: HarnessConfig["features"][number] }) {
  return (
    <SettingRow
      label={
        <span className="flex items-center gap-2">
          {feature.available ? (
            <Check aria-hidden className="size-4 shrink-0 text-muted-foreground" />
          ) : (
            <X aria-hidden className="size-4 shrink-0 text-subtle-foreground" />
          )}
          {feature.label}
        </span>
      }
      description={
        feature.reason !== null || feature.termsUrl !== null ? (
          <>
            {feature.reason !== null ? <span className="block">{feature.reason}</span> : null}
            {feature.termsUrl !== null ? (
              <a
                href={feature.termsUrl}
                target="_blank"
                rel="noreferrer"
                className="underline underline-offset-2 hover:text-foreground"
              >
                Terms of service
              </a>
            ) : null}
          </>
        ) : undefined
      }
      control={<span className="text-2sm text-subtle-foreground">{feature.status}</span>}
    />
  );
}

type Write = (harness: Harness, path: string, value: JsonValue, refused: (error: string) => void, saved?: () => void) => void;

/** A text setting whose refusal shows under its row rather than in a toast. */
function CheckedTextRow({ description, onSave, ...row }: Omit<ComponentProps<typeof TextRow>, "onCommit"> & {
  onSave: (value: string, refused: (error: string) => void, saved: () => void) => void;
}) {
  const [error, setError] = useState<string | null>(null);
  return (
    <TextRow
      {...row}
      description={error === null ? description : <span className="text-destructive">{error}</span>}
      onCommit={(value) => onSave(value, setError, () => setError(null))}
    />
  );
}

/** A harness's own page: the breadcrumb back to the list, then its connection, delegation, models and adapter. */
function HarnessDetail({
  config,
  name,
  canDisable,
  hostId,
  version,
  onBack,
  onChanged,
  onToggle,
  onRetry,
  onWrite,
  onAction,
  usage,
  settings,
  fleetDevice,
  isBusy,
  run,
}: {
  config: HarnessConfig;
  name: string;
  /** Whether it can be switched off: the last one that is on cannot. */
  canDisable: boolean;
  hostId?: string | null;
  version: ReturnType<typeof agentUpdate>;
  onBack?: () => void;
  onChanged: () => void;
  onToggle: () => void;
  onRetry: () => void;
  onWrite: Write;
  onAction: (action: HarnessTerminalAction) => void;
  usage: UsageWindow[];
  settings: JsonValue | null;
  fleetDevice: FleetDeviceUpdate | undefined;
  isBusy: (key: string) => boolean;
  run: (key: string, fn: () => Promise<unknown>) => Promise<unknown>;
}) {
  const [signingOut, setSigningOut] = useState(false);
  const envCount = useAppStore((state) => Object.keys(state.environments).length);
  const multiDevice = envCount > 1;
  const { harness, claude, setup } = config;
  const action = { harness, name, onAction };
  const delegation = delegationView(config);
  const groups = usagePools(usage.filter((window) => window.harness === harness)).map((pool) => ({
    value: pool.key,
    label: pool.name ?? name,
  }));
  const chosenGroup = usageGroupSetting(settings, harness);
  const groupValue = chosenGroup !== null && groups.some((group) => group.value === chosenGroup) ? chosenGroup : ALL_GROUPS;

  const handleSignOut = () => {
    setSigningOut(true);
    void signOutHarness(harness, hostId)
      .then(() => {
        toast.success(`Signed out of ${name}`);
        onChanged();
      })
      .catch((error: unknown) => toast.error(`Could not sign out of ${name}`, { description: messageOf(error) }))
      .finally(() => setSigningOut(false));
  };

  const write = (path: string, value: JsonValue) => onWrite(harness, path, value, notSaved("That setting was not saved"));
  const live = version.live;
  const liveActive = fleetDevice !== undefined && live != null && isActiveHarnessUpdate(live);

  return (
    <div>
      <header className="flex flex-col gap-1.5 px-4 md:px-6">
        {onBack && (
          <div className="-ml-2.5 flex">
            <Button
              variant="ghost"
              size="compact"
              aria-label="Back to Agents"
              onClick={onBack}
              className="text-subtle-foreground"
            >
              <ArrowLeft aria-hidden />
              Back to agents
            </Button>
          </div>
        )}
        <div className="flex items-center gap-2">
          <HarnessLogo harness={harness} size={16} className="text-primary" />
          <h2 className="text-lg font-semibold text-foreground">{name}</h2>
        </div>
      </header>

      <SettingsSection title="Connection">
        <SwitchRow
          label={`Enable ${name}`}
          description="Offer it for new sessions and as a subagent target in running ones."
          checked={config.enabled}
          disabled={config.enabled && !canDisable}
          onChange={onToggle}
        />
        <SettingRow
          label="CLI installation"
          description={
            setup.installed ? (
              <>
                <span className="block truncate font-mono">{setup.executable ?? "Installed on PATH"}</span>
                <VersionLine version={version} />
                {version.update?.command ? (
                  <code className="block text-xs break-all text-muted-foreground">{version.update.command}</code>
                ) : null}
              </>
            ) : (
              <>
                <span className="block">Not installed globally on this machine.</span>
                {setup.installCommand !== null ? (
                  <span className="block truncate font-mono text-xs">{setup.installCommand}</span>
                ) : null}
              </>
            )
          }
          control={
            !setup.installed ? (
              <HarnessActionButton {...action} kind="install" variant="default" />
            ) : liveActive && fleetDevice !== undefined && live != null ? (
              <HarnessActionControl device={fleetDevice} harness={live} isBusy={isBusy} run={run} />
            ) : version.update?.command ? (
              <HarnessActionButton {...action} kind="update" disabled={version.checking} />
            ) : undefined
          }
        />
        {setup.installed ? (
          <SettingRow
            label="Account"
            description={
              setup.authenticated === true
                ? setup.account
                  ? `Signed in as ${setup.account}.`
                  : "Signed in."
                : setup.authenticated === false
                  ? "Not signed in."
                  : `Manage ${name}'s local CLI sign-in.`
            }
            control={
              setup.authenticated === true ? (
                <>
                  <HarnessActionButton {...action} kind="switchAccount" />
                  {setup.canSignOut ? (
                    <Button
                      variant="ghost"
                      size="compact"
                      aria-label={`Sign out of ${name}`}
                      disabled={signingOut}
                      onClick={handleSignOut}
                      className="text-muted-foreground hover:text-destructive"
                    >
                      {signingOut ? <Spinner className="size-3.5" /> : <LogOut aria-hidden />}
                      Sign out
                    </Button>
                  ) : null}
                </>
              ) : (
                <HarnessActionButton {...action} kind="signIn" variant="default" />
              )
            }
          />
        ) : null}
        {claude === null ? null : (
          <CheckedTextRow
            label="Executable"
            name="Claude executable"
            description="Leave empty to use the one on PATH."
            value={claude.executable ?? ""}
            placeholder={claude.found ?? "not found"}
            onSave={(next, refused, saved) => onWrite(harness, "claude_path", next === "" ? null : next, refused, saved)}
          />
        )}
      </SettingsSection>

      <SettingsSection title="Delegation">
        <SwitchRow
          label="Start other agents"
          description={delegation.detail}
          checked={delegation.on}
          disabled={delegation.disabled}
          onChange={(next) => write(delegationPath(harness), next)}
        />
      </SettingsSection>

      <SettingsSection
        title="Models"
        footnote={harness === "vibe"
          ? "Choosing a model or thinking level for a session or subagent can change Vibe's saved defaults."
          : undefined}
      >
        <ModelsRow config={config} name={name} hostId={hostId} onChanged={onChanged} onRetry={onRetry} />
      </SettingsSection>

      <SettingsSection title="Usage display">
        {groups.length === 0 ? (
          <SettingRow
            label="Model group"
            description={`Groups appear here when ${name} reports usage limits.`}
          />
        ) : (
          <SelectRow
            label="Model group"
            name="Usage model group"
            description="Which of this agent's limits the sidebar, phone button and model picker show."
            value={groupValue}
            fallback={ALL_GROUPS}
            choices={[{ value: ALL_GROUPS, label: "All model groups" }, ...groups]}
            onPick={(next) => write("usage_group", next === ALL_GROUPS ? null : next)}
          />
        )}
      </SettingsSection>

      {claude === null ? null : (
        <SettingsSection title="Claude Code">
          <SwitchRow
            label={
              <span className="inline-flex flex-wrap items-center gap-2">
                <span>Claude in Chrome</span>
                {multiDevice ? <ScopeBadge synced={envCount} title="Syncs across all connected devices" /> : null}
              </span>
            }
            name="Claude in Chrome"
            description={`Start new sessions with browser integration.${multiDevice ? " Syncs across all connected devices." : ""}`}
            checked={claude.chrome}
            fallback={false}
            onChange={(next) => write("chrome_default", next)}
            resetLabel="Revert Claude in Chrome to default"
          />
          <CheckedTextRow
            label="Hidden skills"
            description="Comma-separated names. Claude Code’s settings.json takes precedence."
            value={claude.hiddenSkills}
            placeholder="none, e.g. dataviz"
            onSave={(next, refused, saved) => onWrite(harness, "limits", next, refused, saved)}
          />
          {claude.costly.map((found) => (
            <SettingRow
              key={`costly-${found.name}`}
              label={found.name}
              description={
                <span className="text-warning">
                  Set in {found.source}. {found.effect}
                </span>
              }
            />
          ))}
        </SettingsSection>
      )}

      <SettingsSection
        title="What it supports"
        footnote="Some of these also depend on your account and settings."
      >
        {config.features.map((feature) => (
          <FeatureRow key={feature.label} feature={feature} />
        ))}
      </SettingsSection>
    </div>
  );
}

// ---- the page -------------------------------------------------------------------------------------------------------

const notSaved = (title: string) => (error: string) => void toast.error(title, { description: error });

/** Radix Select treats an empty item value as the placeholder, so the all-groups choice has its own sentinel. */
const ALL_GROUPS = "*";

const EMPTY_HARNESS_UPDATES: HarnessUpdateState[] = [];
const EMPTY_USAGE: UsageWindow[] = [];

/**
 * Settings → Harnesses: which adapters run and what each one offers. The host holds
 * every rule (`host/harness/page.ts`); this page names them and draws them.
 */
export function HarnessSection({ hostId, agent, onSelectAgent }: {
  hostId?: string | null;
  agent?: Harness | null;
  onSelectAgent?: (agent: Harness) => void;
} = {}) {
  const infos = useAppStore((state) =>
    hostId && state.environments[hostId] ? state.environments[hostId].harnesses : state.harnesses,
  );
  const envStatus = useAppStore((state) => (hostId ? state.environments[hostId]?.status : undefined));
  const envName = useAppStore((state) => (hostId ? state.environments[hostId]?.name : undefined));
  const targetReady = envStatus === undefined || envStatus === "open";
  const [localAgent, setLocalAgent] = useState<Harness | null>(null);
  const open = onSelectAgent ? agent ?? null : localAgent;
  const [terminalAction, setTerminalAction] = useState<HarnessTerminalAction | null>(null);
  const target = useAppStore((state) => hostId ?? state.primaryHostId);
  const usage = useAppStore((state) => (hostId ? (state.environments[hostId]?.usage ?? EMPTY_USAGE) : state.usage));
  const usageSettings = useAppStore((state) =>
    hostId ? (state.environments[hostId]?.settings ?? null) : state.settings,
  );
  const targetOpen = useAppStore((state) => target !== null && state.environments[target]?.status === "open");
  const automatic = useAppStore((state) =>
    settingFlag(target ? state.environments[target]?.settings ?? null : state.settings, "auto_update", true),
  );
  const report = useUpdateReport(target);
  const client = useQueryClient();
  const fleet = useFleetUpdates();
  const fleetDevice = target !== null ? fleet.find((d) => d.hostId === target) : undefined;
  const { isBusy, run } = usePendingActions();
  const liveHarnesses = useAppStore((state) =>
    target !== null ? (state.environments[target]?.update?.harnesses ?? EMPTY_HARNESS_UPDATES) : EMPTY_HARNESS_UPDATES,
  );
  const liveOf = (harness: Harness): HarnessUpdateState | null =>
    liveHarnesses.find((h) => h.harness === harness) ?? null;
  // When the host advertises harness-updates-v1, its live harness data is authoritative — stale report entries
  // for harnesses missing from the live list are never resurrected.
  const authoritative = useAppStore((state) =>
    target !== null ? supportsHarnessUpdates(state.environments[target]) : false,
  );

  const infoByHarness = useMemo(() => new Map(infos.map((info) => [info.harness, info])), [infos]);
  const known: Harness[] = useMemo(
    () => (infoByHarness.size > 0 ? [...infoByHarness.keys()] : [...HARNESSES]),
    [infoByHarness],
  );
  // A narrow signature of the fields a config read can stale on (models, efforts, permissions, capabilities),
  // instead of stringifying the whole info into every query key on every render.
  const infoSignatures = useMemo(() => {
    const signatures = new Map<Harness, string>();
    for (const info of infos) {
      signatures.set(
        info.harness,
        [
          info.enabled ? "1" : "0",
          info.problem ?? "",
          info.signedOut ? "1" : "0",
          info.checking ? "1" : "0",
          info.modelsError ?? "",
          info.models.map((model) => `${model.id}:${model.name}:${(model.efforts ?? []).join(",")}`).join(","),
          info.efforts.join(","),
          info.permissions.join(","),
          info.capabilities.join(","),
        ].join("|"),
      );
    }
    return signatures;
  }, [infos]);
  const host = hostId ?? null;

  // The first visit to a host asks each harness for its models again, so a sign-in made outside m4code since the host
  // started shows. It is kept for the app's life; a failed one asks again on the next visit.
  const doctor = useQuery({
    queryKey: ["harnessDoctor", host],
    queryFn: () => refreshHarnesses(hostId),
    enabled: targetReady,
    staleTime: Infinity,
    gcTime: Infinity,
    retry: false,
  });

  // Every harness's page reads one answer each, and every write asks for them again: the host holds the rules. A new
  // `harnesses` event (a model lookup finished) changes `infos` and reads them again too. Each harness loads
  // independently so one slow probe does not block the rest, and the last answers stay cached across visits.
  const reads = useQueries({
    queries: known.map((harness) => ({
      queryKey: ["harnessConfigs", host, harness, infoSignatures.get(harness)],
      queryFn: () => readHarness(harness, hostId),
      enabled: targetReady,
      gcTime: Infinity,
    })),
  });
  const configs: Partial<Record<Harness, HarnessConfig>> = {};
  const errors: Partial<Record<Harness, unknown>> = {};
  known.forEach((harness, index) => {
    const query = reads[index];
    if (query?.data !== undefined) configs[harness] = query.data;
    if (query?.error) errors[harness] = query.error;
  });
  const failure = doctor.error;

  // Versions are checked on the first visit while the app runs, unless automatic checks are off, then by the
  // six-hourly check or the button.
  useEffect(() => {
    if (automatic && targetOpen && target !== null && report === undefined) void checkUpdates(target);
  }, [automatic, target, targetOpen, report]);

  const reload = () => void client.invalidateQueries({ queryKey: ["harnessConfigs", host] });

  // The enabled list comes from the host's own harness list, which is complete and re-published on every settings
  // write. Each per-harness read above can fail on its own, and a list rebuilt from whichever reads succeeded would
  // silently drop the harnesses that failed — disabling them behind the user's back on the next toggle. Only a
  // harness missing from the host's list altogether falls back to its own read.
  const enabled = known.filter((harness) => {
    const info = infoByHarness.get(harness);
    return info === undefined ? configs[harness]?.enabled === true : info.enabled;
  });
  const nameOf = (harness: Harness) => harnessLabel(harness, infoByHarness.get(harness));
  const retry = (harness: Harness) => {
    void refreshHarnesses(hostId)
      .then(() => client.invalidateQueries({ queryKey: ["harnessConfigs", host] }))
      .catch((error: unknown) => toast.error(`Could not ask ${nameOf(harness)} again`, { description: messageOf(error) }));
  };

  const write: Write = (harness, path, value, refused, saved) => {
    void writeHarness(harness, path, value, hostId)
      .then(() => {
        saved?.();
        reload();
      })
      .catch((error: unknown) => refused(String(error)));
  };
  const flipEnabled = (harness: Harness) =>
    write(harness, "enabled_harnesses", toggledHarnesses(enabled, harness), notSaved("That agent was not changed"));

  const detail = open === null ? undefined : configs[open];
  return (
    <>
      {open !== null && detail !== undefined ? (
        <HarnessDetail
          config={detail}
          name={nameOf(open)}
          canDisable={enabled.length > 1}
          hostId={hostId}
          version={agentUpdate(report, open, liveOf(open), authoritative)}
          onBack={onSelectAgent ? undefined : () => setLocalAgent(null)}
          onChanged={reload}
          onToggle={() => flipEnabled(open)}
          onRetry={() => retry(open)}
          onWrite={write}
          onAction={setTerminalAction}
          usage={usage}
          settings={usageSettings}
          fleetDevice={fleetDevice}
          isBusy={isBusy}
          run={run}
        />
      ) : (
        <div>
          <SettingsSection
            title="Your agents"
            footnote="Installed another way? Update it with the same installer."
            action={target !== null && targetOpen ? <CheckUpdatesButton hostId={target} /> : undefined}
          >
            {known.map((harness) => (
              <HarnessRow
                key={harness}
                harness={harness}
                config={configs[harness]}
                error={errors[harness]}
                name={nameOf(harness)}
                canDisable={enabled.length > 1}
                onOpen={() => (onSelectAgent ?? setLocalAgent)(harness)}
                onToggle={() => flipEnabled(harness)}
                onRetry={() => retry(harness)}
                onAction={setTerminalAction}
                version={agentUpdate(report, harness, liveOf(harness), authoritative)}
                fleetDevice={fleetDevice}
                isBusy={isBusy}
                run={run}
              />
            ))}
          </SettingsSection>
          {!targetReady ? (
            <p className="mt-2 px-4 md:px-6 text-2sm text-warning">
              {envName ?? "This device"} is currently {envStatus === "offline" ? "offline" : "connecting"}. Connect to it to configure its harnesses.
            </p>
          ) : failure === null ? null : (
            <p className="mt-2 px-4 md:px-6 text-2sm text-warning">Couldn't read the harness settings: {String(failure)}</p>
          )}
        </div>
      )}
      <HarnessTerminal
        action={terminalAction}
        hostId={hostId}
        onClose={() => setTerminalAction(null)}
        onNextAction={setTerminalAction}
        onFinished={() => {
          reload();
          const kind = terminalAction?.kind;
          if (target !== null && (kind === "update" || (kind === "install" && report !== undefined))) void checkUpdates(target);
        }}
      />
    </>
  );
}
