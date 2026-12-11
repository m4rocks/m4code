import { ArrowLeft, Check, ChevronDown, X } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";

import type { Harness } from "@/protocol/Harness";
import type { HarnessConfig } from "@/protocol/HarnessConfig";
import type { JsonValue } from "@/protocol/serde_json/JsonValue";
import { cn } from "@/lib/utils";
import { useAppStore } from "@/runtime/store";
import { Button } from "@/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/ui/popover";
import { Spinner } from "@/ui/spinner";
import { Switch } from "@/ui/switch";

import { HarnessLogo } from "@/components/HarnessLogo";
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
import { readHarness, refreshHarnesses, writeHarness } from "./harnessApi";
import { SettingRow, SettingsSection, SettingText } from "../rows";
import { HARNESSES, harnessLabel } from "../settings.logic";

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
}: {
  harness: Harness;
  /** Missing while its settings load: the row is named, with nothing to flip yet. */
  config: HarnessConfig | undefined;
  name: string;
  onOpen: () => void;
  onToggle: () => void;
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
  return (
    <SettingRow
      label={<HarnessName harness={harness} name={name} enabled={config.enabled} />}
      description={
        <>
          <span className={cn("block", TONE[status.tone])}>{status.text}</span>
          {showPicked ? <span className="block truncate">{names.join(" · ")}</span> : null}
          {config.warning !== null ? (
            <span className="block text-warning">{config.warning}</span>
          ) : null}
        </>
      }
      control={
        <>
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
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger asChild>
            <Button
              variant="outline"
              size="sm"
              aria-label={`Choose ${name}'s models`}
              className="min-w-40 justify-between bg-card font-normal"
            >
              <span className="max-w-[200px] truncate">{modelsValue(config)}</span>
              <ChevronDown aria-hidden className="text-muted-foreground" />
            </Button>
          </PopoverTrigger>
          <PopoverContent align="end" className="w-[348px] p-0">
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
}: {
  config: HarnessConfig;
  name: string;
  /** The harnesses that are on now, which a switch writes back as a list. */
  enabled: Harness[];
  hostId?: string | null;
  onBack: () => void;
  onChanged: () => void;
}) {
  const [executableError, setExecutableError] = useState<string | null>(null);
  const [skillsError, setSkillsError] = useState<string | null>(null);
  const harness = config.harness;
  const claude = config.claude;
  const delegation = delegationView(config);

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
          description={
            <>
              <span className="block">{delegation.detail}</span>
              {config.warning === null ? null : <span className="block text-warning">{config.warning}</span>}
            </>
          }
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

      <SettingsSection title="Models">
        <ModelsRow config={config} name={name} hostId={hostId} onChanged={onChanged} />
      </SettingsSection>

      {claude === null ? null : (
        <SettingsSection title="Claude Code">
          <SettingRow
            label="Claude in Chrome"
            description="Start new sessions with browser integration."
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
  const [open, setOpen] = useState<Harness | null>(null);
  const [configs, setConfigs] = useState<Partial<Record<Harness, HarnessConfig>>>({});
  const [failure, setFailure] = useState<string | null>(null);
  const [reloads, setReloads] = useState(0);

  const known: Harness[] = infos.length > 0 ? infos.map((info) => info.harness) : [...HARNESSES];
  const key = known.join(",");

  // Opening the page asks each harness for its models again, as the old app did, so a sign-in or an update made
  // since the host started shows here.
  useEffect(() => {
    refreshHarnesses(hostId).catch((error: unknown) => setFailure(String(error)));
  }, [hostId]);

  // Every harness's page reads one answer each, and every write asks for them again: the host holds the rules. A new
  // `harnesses` event (a model lookup finished) reads them again too.
  useEffect(() => {
    let live = true;
    const ids = key.split(",").filter((id): id is Harness => (HARNESSES as readonly string[]).includes(id));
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
  }, [key, reloads, infos, hostId]);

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
  if (open !== null && detail !== undefined) {
    return (
      <HarnessDetail
        config={detail}
        name={nameOf(open)}
        enabled={enabled}
        hostId={hostId}
        onBack={() => setOpen(null)}
        onChanged={reload}
      />
    );
  }

  return (
    <div>
      <SettingsSection
        title="Connected harnesses"
        footnote="Configure a harness to choose its models and how it behaves."
      >
        {known.map((harness) => (
          <HarnessRow
            key={harness}
            harness={harness}
            config={configs[harness]}
            name={nameOf(harness)}
            onOpen={() => setOpen(harness)}
            onToggle={() => flipEnabled(harness)}
          />
        ))}
      </SettingsSection>
      {failure === null ? null : (
        <p className="mt-1.5 px-6 text-[12.5px] text-warning">Couldn't read the harness settings: {failure}</p>
      )}
    </div>
  );
}
