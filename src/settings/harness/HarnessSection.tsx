import { ArrowLeft, Check, ChevronDown, Download, LogIn, LogOut, RefreshCw, X } from "lucide-react";
import { lazy, Suspense, useEffect, useState } from "react";
import { toast } from "sonner";

import { HarnessLogo } from "@/components/HarnessLogo";
import type { HarnessTerminalAction } from "@/components/HarnessTerminalDialog";
import { messageOf } from "@/lib/errors";
import { HARNESSES, harnessLabel, isHarness } from "@/lib/harness";
import { cn } from "@/lib/utils";
import type { Harness } from "@/protocol/Harness";
import type { HarnessConfig } from "@/protocol/HarnessConfig";
import type { JsonValue } from "@/protocol/serde_json/JsonValue";
import { useAppStore } from "@/runtime/store";
import { Button } from "@/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/ui/popover";
import { Spinner } from "@/ui/spinner";
import { Switch } from "@/ui/switch";

import { HarnessModelsPicker } from "./HarnessModelsPicker";
import {
  delegationPath,
  delegationView,
  modelsDetail,
  modelsValue,
  pickedNames,
  statusLine,
  toggledHarnesses,
  type RowTone,
} from "./harness.logic";
import { readHarness, refreshHarnesses, signOutHarness, writeHarness } from "./harnessApi";
import { ScopeBadge, SettingRow, SettingsSection, SettingText } from "../rows";

// xterm comes with it, so it loads when an install or sign-in first opens a terminal, not with the app.
const HarnessTerminalDialog = lazy(() =>
  import("@/components/HarnessTerminalDialog").then((m) => ({ default: m.HarnessTerminalDialog })),
);

const TONE: Record<RowTone, string> = {
  subtle: "text-subtle-foreground",
  muted: "text-muted-foreground",
  warning: "text-warning",
};

/** A harness's mark and name, as its row and its page's heading show them. */
function HarnessName({ harness, name, enabled }: { harness: Harness; name: string; enabled: boolean }) {
  return (
    <span className="flex items-center gap-2">
      <HarnessLogo harness={harness} size={14} mono={!enabled} className={enabled ? "text-primary" : "text-subtle-foreground"} />
      <span className={enabled ? "text-foreground" : "text-muted-foreground"}>{name}</span>
    </span>
  );
}

// ---- the list -------------------------------------------------------------------------------------------------------

/** One harness's row: its mark and name, what it is doing, the models it offers, the way into its page and its switch. */
function HarnessRow({
  harness,
  config,
  name,
  onOpen,
  onToggle,
  onAction,
}: {
  harness: Harness;
  /** Missing while its settings load: the row is named, with nothing to flip yet. */
  config: HarnessConfig | undefined;
  name: string;
  onOpen: () => void;
  onToggle: () => void;
  onAction: (action: HarnessTerminalAction) => void;
}) {
  if (config === undefined) {
    return (
      <SettingRow
        label={<HarnessName harness={harness} name={name} enabled={false} />}
        description={
          <span className="inline-flex items-center gap-1.5">
            <Spinner className="size-[13px]" />
            Loading…
          </span>
        }
        control={
          <>
            <Button variant="outline" size="xs" disabled>
              Configure
            </Button>
            <Switch aria-label={`Enable ${name}`} checked={false} disabled />
          </>
        }
      />
    );
  }
  const status = statusLine(config);
  const names = pickedNames(config);
  const showPicked = config.enabled && config.delegation.on && names.length > 0;
  // Older paired hosts may not include `setup` on `HarnessConfig`.
  const setup = config.setup as HarnessConfig["setup"] | undefined;
  const accountSummary =
    setup === undefined
      ? null
      : !setup.installed
        ? "Not installed on this machine"
        : setup.authenticated === true
          ? setup.account
            ? `Signed in · ${setup.account}`
            : "Signed in"
          : setup.authenticated === false
            ? "Not signed in"
            : null;
  return (
    <SettingRow
      label={<HarnessName harness={harness} name={name} enabled={config.enabled} />}
      description={
        <>
          <span className={cn("block", TONE[status.tone])}>{status.text}</span>
          {accountSummary !== null ? (
            <span
              className={cn(
                "block truncate",
                setup?.installed && setup.authenticated === false ? "text-warning" : "text-muted-foreground",
              )}
            >
              {accountSummary}
            </span>
          ) : null}
          {showPicked ? <span className="block truncate">{names.join(" · ")}</span> : null}
        </>
      }
      control={
        <>
          {setup !== undefined && !setup.installed ? (
            <Button
              variant="outline"
              size="xs"
              aria-label={`Install ${name}`}
              onClick={() => onAction({ harness, name, kind: "install" })}
              className="gap-1"
            >
              <Download aria-hidden className="size-3" />
              Install
            </Button>
          ) : setup?.installed && setup.authenticated === false ? (
            <Button
              variant="outline"
              size="xs"
              aria-label={`Sign in to ${name}`}
              onClick={() => onAction({ harness, name, kind: "signIn" })}
              className="gap-1"
            >
              <LogIn aria-hidden className="size-3" />
              Sign in
            </Button>
          ) : null}
          <Button variant="outline" size="xs" aria-label={`Configure ${name}`} onClick={onOpen}>
            Configure
          </Button>
          <Switch
            aria-label={`${config.enabled ? "Disable" : "Enable"} ${name}`}
            checked={config.enabled}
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
}: {
  config: HarnessConfig;
  name: string;
  hostId?: string | null;
  onChanged: () => void;
}) {
  const [open, setOpen] = useState(false);
  const unavailable = config.problem !== null || config.models.length === 0;
  return (
    <SettingRow
      label="Models"
      description={
        <>
          <span className="block">{modelsDetail(config)}</span>
          {config.problem === null ? null : (
            <span className="block text-warning">
              Couldn't load {name}'s models: {config.problem}
            </span>
          )}
        </>
      }
      control={
        <Popover open={!unavailable && open} onOpenChange={setOpen}>
          <PopoverTrigger asChild>
            <Button
              variant="outline"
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
            />
          </PopoverContent>
        </Popover>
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
            <Check aria-hidden className="size-[15px] shrink-0 text-muted-foreground" />
          ) : (
            <X aria-hidden className="size-[15px] shrink-0 text-subtle-foreground" />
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
      control={<span className="text-[12.5px] text-subtle-foreground">{feature.status}</span>}
    />
  );
}

/** A harness's own page: the breadcrumb back to the list, then its connection, delegation, models and adapter. */
function HarnessDetail({
  config,
  name,
  enabled,
  hostId,
  onBack,
  onChanged,
  onAction,
}: {
  config: HarnessConfig;
  name: string;
  /** The harnesses that are on now, which a switch writes back as a list. */
  enabled: Harness[];
  hostId?: string | null;
  onBack: () => void;
  onChanged: () => void;
  onAction: (action: HarnessTerminalAction) => void;
}) {
  const [executableError, setExecutableError] = useState<string | null>(null);
  const [skillsError, setSkillsError] = useState<string | null>(null);
  const [signingOut, setSigningOut] = useState(false);
  const envCount = useAppStore((state) => Object.keys(state.environments).length);
  const multiDevice = envCount > 1;
  const harness = config.harness;
  const claude = config.claude;
  const setup = config.setup as HarnessConfig["setup"] | undefined;
  const delegation = delegationView(config);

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

  const write = (path: string, value: JsonValue, title?: string) => {
    const req = hostId ? writeHarness(harness, path, value, hostId) : writeHarness(harness, path, value);
    void req
      .then(() => onChanged())
      .catch((error: unknown) => toast.error(title ?? "That setting was not saved", { description: String(error) }));
  };

  /** A text setting whose refusal shows under its row rather than in a toast. */
  const commit = (path: string, value: JsonValue, setError: (error: string | null) => void) => {
    const req = hostId ? writeHarness(harness, path, value, hostId) : writeHarness(harness, path, value);
    void req
      .then(() => {
        setError(null);
        onChanged();
      })
      .catch((error: unknown) => setError(String(error)));
  };

  return (
    <div className="mt-1">
      <header className="flex flex-col gap-1.5 px-6">
        <div className="-ml-2 flex items-center gap-1 text-[13px] text-subtle-foreground">
          <Button
            variant="ghost"
            size="xs"
            aria-label="Back to Harnesses"
            onClick={onBack}
            className="gap-1 px-2 text-[12.5px] font-medium text-subtle-foreground"
          >
            <ArrowLeft aria-hidden />
            Harnesses
          </Button>
          <span>/</span>
          <span className="pl-1 text-muted-foreground">{name}</span>
        </div>
        <div className="flex items-center gap-2">
          <HarnessLogo harness={harness} size={16} className="text-primary" />
          <h2 className="text-[16px] font-semibold text-foreground">{name}</h2>
        </div>
      </header>

      <SettingsSection title="Connection">
        <SettingRow
          label={`Enable ${name}`}
          description="Make this harness available for new sessions."
          control={
            <Switch
              aria-label={`Enable ${name}`}
              checked={config.enabled}
              onCheckedChange={() =>
                write("enabled_harnesses", toggledHarnesses(enabled, harness), "That harness was not changed")
              }
            />
          }
        />
        {setup === undefined ? null : (
          <SettingRow
            label="CLI installation"
            description={
              setup.installed ? (
                <span className="block truncate font-mono">{setup.executable ?? "Installed on PATH"}</span>
              ) : (
                <>
                  <span className="block">Not installed globally on this machine.</span>
                  {setup.installCommand !== null ? (
                    <span className="block truncate font-mono text-[11.5px]">{setup.installCommand}</span>
                  ) : null}
                </>
              )
            }
            control={
              setup.installed ? undefined : (
                <Button
                  variant="default"
                  size="xs"
                  aria-label={`Install ${name}`}
                  onClick={() => onAction({ harness, name, kind: "install" })}
                  className="gap-1"
                >
                  <Download aria-hidden className="size-3" />
                  Install
                </Button>
              )
            }
          />
        )}
        {setup?.installed ? (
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
                  <Button
                    variant="outline"
                    size="xs"
                    aria-label={`Switch ${name} account`}
                    onClick={() => onAction({ harness, name, kind: "switchAccount" })}
                    className="gap-1"
                  >
                    <RefreshCw aria-hidden className="size-3" />
                    Switch account
                  </Button>
                  {setup.canSignOut ? (
                    <Button
                      variant="ghost"
                      size="xs"
                      aria-label={`Sign out of ${name}`}
                      disabled={signingOut}
                      onClick={handleSignOut}
                      className="gap-1 text-muted-foreground hover:text-destructive"
                    >
                      {signingOut ? <Spinner className="size-3" /> : <LogOut aria-hidden className="size-3" />}
                      Sign out
                    </Button>
                  ) : null}
                </>
              ) : (
                <Button
                  variant="default"
                  size="xs"
                  aria-label={`Sign in to ${name}`}
                  onClick={() => onAction({ harness, name, kind: "signIn" })}
                  className="gap-1"
                >
                  <LogIn aria-hidden className="size-3" />
                  Sign in
                </Button>
              )
            }
          />
        ) : null}
        {claude === null ? null : (
          <SettingRow
            label="Executable"
            description={
              executableError === null ? (
                "Leave empty to use the one on PATH."
              ) : (
                <span className="text-destructive">{executableError}</span>
              )
            }
            onReset={claude.executable ? () => commit("claude_path", null, setExecutableError) : undefined}
            control={
              <SettingText
                label="Claude executable"
                value={claude.executable ?? ""}
                placeholder={claude.found ?? "not found"}
                onCommit={(next) => commit("claude_path", next === "" ? null : next, setExecutableError)}
              />
            }
          />
        )}
      </SettingsSection>

      <SettingsSection title="Delegation">
        <SettingRow
          label="Allow cross-harness subagents"
          description={delegation.detail}
          control={
            <Switch
              aria-label="Allow cross-harness subagents"
              checked={delegation.on}
              disabled={delegation.disabled}
              onCheckedChange={() => write(delegationPath(harness), !delegation.on)}
            />
          }
        />
      </SettingsSection>

      <SettingsSection
        title="Models"
        footnote={harness === "vibe"
          ? "Choosing a model or thinking level for a session or subagent can change Vibe's saved defaults."
          : undefined}
      >
        <ModelsRow config={config} name={name} hostId={hostId} onChanged={onChanged} />
      </SettingsSection>

      {claude === null ? null : (
        <SettingsSection title="Claude Code">
          <SettingRow
            label={
              <span className="inline-flex flex-wrap items-center gap-2">
                <span>Claude in Chrome</span>
                {multiDevice ? (
                  <ScopeBadge
                    kind="synced"
                    compact
                    label={`Synced to ${envCount} devices`}
                    title="Syncs across all connected devices"
                  />
                ) : null}
              </span>
            }
            description={
              multiDevice
                ? "Start new sessions with browser integration. Syncs across all connected devices."
                : "Start new sessions with browser integration."
            }
            onReset={claude.chrome ? () => write("chrome_default", false) : undefined}
            resetLabel="Revert Claude in Chrome to default"
            control={
              <Switch
                aria-label="Claude in Chrome"
                checked={claude.chrome}
                onCheckedChange={() => write("chrome_default", !claude.chrome)}
              />
            }
          />
          <SettingRow
            label="Hidden skills"
            description={
              skillsError === null ? (
                "Comma-separated names. Claude Code’s settings.json takes precedence."
              ) : (
                <span className="text-destructive">{skillsError}</span>
              )
            }
            onReset={claude.hiddenSkills !== "" ? () => commit("limits", "", setSkillsError) : undefined}
            control={
              <SettingText
                label="Hidden skills"
                value={claude.hiddenSkills}
                placeholder="none, e.g. dataviz"
                onCommit={(next) => commit("limits", next, setSkillsError)}
              />
            }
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
        title="Adapter features"
        footnote="Reported by the adapter. Availability can also depend on session commands, authentication and your settings."
      >
        {config.features.map((feature) => (
          <FeatureRow key={feature.label} feature={feature} />
        ))}
      </SettingsSection>
    </div>
  );
}

// ---- the page -------------------------------------------------------------------------------------------------------

/**
 * Settings → Harnesses: which adapters run and what each one offers. The host holds
 * every rule (`workers/harnesses.rs`); this page names them and draws them.
 */
export function HarnessSection({ hostId }: { hostId?: string | null } = {}) {
  const infos = useAppStore((state) =>
    hostId && state.environments[hostId] ? state.environments[hostId].harnesses : state.harnesses,
  );
  const env = useAppStore((state) => (hostId ? state.environments[hostId] : undefined));
  const targetReady = env === undefined || env.status === "open";
  const [open, setOpen] = useState<Harness | null>(null);
  const [terminalAction, setTerminalAction] = useState<HarnessTerminalAction | null>(null);
  const [configs, setConfigs] = useState<Partial<Record<Harness, HarnessConfig>>>({});
  const [failure, setFailure] = useState<string | null>(null);
  const [reloads, setReloads] = useState(0);

  const known: Harness[] = infos.length > 0 ? infos.map((info) => info.harness) : [...HARNESSES];
  const key = known.join(",");

  // Opening the page asks each harness for its models again, as the old app did, so a sign-in or an update made
  // since the host started shows here.
  useEffect(() => {
    if (!targetReady) return;
    refreshHarnesses(hostId).catch((error: unknown) => setFailure(String(error)));
  }, [hostId, targetReady]);

  // Every harness's page reads one answer each, and every write asks for them again: the host holds the rules. A new
  // `harnesses` event (a model lookup finished) reads them again too.
  useEffect(() => {
    if (!targetReady) return;
    let live = true;
    const ids = key.split(",").filter(isHarness);
    void Promise.all(ids.map((harness) => readHarness(harness, hostId)))
      .then((list) => {
        if (!live) return;
        setConfigs(
          Object.fromEntries(list.map((config) => [config.harness, config])) as Partial<Record<Harness, HarnessConfig>>,
        );
        setFailure(null);
      })
      .catch((error: unknown) => {
        if (live) setFailure(String(error));
      });
    return () => {
      live = false;
    };
  }, [key, reloads, infos, hostId, targetReady]);

  const reload = () => setReloads((count) => count + 1);

  const enabled = known.filter((harness) => configs[harness]?.enabled === true);
  const nameOf = (harness: Harness) => harnessLabel(harness, infos.find((info) => info.harness === harness));

  const flipEnabled = (harness: Harness) => {
    if (configs[harness] === undefined) return;
    const next = toggledHarnesses(enabled, harness);
    const req = hostId
      ? writeHarness(harness, "enabled_harnesses", next, hostId)
      : writeHarness(harness, "enabled_harnesses", next);
    void req
      .then(reload)
      .catch((error: unknown) => {
        toast.error("That harness was not changed", { description: String(error) });
      });
  };

  const detail = open === null ? undefined : configs[open];
  return (
    <>
      {open !== null && detail !== undefined ? (
        <HarnessDetail
          config={detail}
          name={nameOf(open)}
          enabled={enabled}
          hostId={hostId}
          onBack={() => setOpen(null)}
          onChanged={reload}
          onAction={setTerminalAction}
        />
      ) : (
        <div>
          <SettingsSection
            title="Connected harnesses"
            footnote="Install a coding agent globally, sign in or switch accounts, and configure its models."
          >
            {known.map((harness) => (
              <HarnessRow
                key={harness}
                harness={harness}
                config={configs[harness]}
                name={nameOf(harness)}
                onOpen={() => setOpen(harness)}
                onToggle={() => flipEnabled(harness)}
                onAction={setTerminalAction}
              />
            ))}
          </SettingsSection>
          {!targetReady ? (
            <p className="mt-1.5 px-6 text-[12.5px] text-warning">
              {env?.name ?? "This device"} is currently {env?.status === "offline" ? "offline" : "connecting"}. Connect to it to configure its harnesses.
            </p>
          ) : failure === null ? null : (
            <p className="mt-1.5 px-6 text-[12.5px] text-warning">Couldn't read the harness settings: {failure}</p>
          )}
        </div>
      )}
      {terminalAction === null ? null : (
        <Suspense fallback={null}>
          <HarnessTerminalDialog
            action={terminalAction}
            hostId={hostId}
            onClose={() => setTerminalAction(null)}
            onFinished={reload}
          />
        </Suspense>
      )}
    </>
  );
}
