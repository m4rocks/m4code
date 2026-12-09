import { ArrowLeft, Check, ChevronDown, X } from "lucide-react";
import { Fragment, useEffect, useState, type KeyboardEvent, type ReactNode } from "react";
import { toast } from "sonner";

import type { Effort } from "@/protocol/Effort";
import type { Harness } from "@/protocol/Harness";
import type { HarnessConfig } from "@/protocol/HarnessConfig";
import type { JsonValue } from "@/protocol/serde_json/JsonValue";
import { cn } from "@/lib/utils";
import { useAppStore } from "@/runtime/store";
import { Button } from "@/ui/button";
import { Input } from "@/ui/input";

import { HarnessLogo } from "./HarnessLogo";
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
import { SettingRow, SettingSelect, SettingsSection } from "./rows";
import {
  HARNESSES,
  MODEL_DEFAULT,
  PERMISSIONS,
  allModelChoices,
  decodeModel,
  effortLabel,
  harnessLabel,
  modelChoices,
  permissionLabel,
  settingChoice,
  settingText,
  storedModel,
} from "./settings.logic";
import { writeSetting } from "./writer";

const EFFORTS: readonly Effort[] = ["low", "medium", "high", "xhigh", "max"];

/** A model no harness reports any more would leave the picker on nothing; keep it visible as its own entry. */
function withStored(choices: { value: string; label: string }[], stored: string) {
  if (stored === MODEL_DEFAULT) return choices;
  if (choices.some((choice) => choice.value === stored)) return choices;
  return [{ value: stored, label: stored }, ...choices];
}

// ---- the old page's row primitives ----------------------------------------------------------------------------------

const TONE: Record<RowTone, string> = {
  subtle: "text-subtle-foreground",
  muted: "text-muted-foreground",
  warning: "text-warning",
};

/** A Settings section: the quiet uppercase heading and the band of rows under it, divided by hairlines. */
function Group({ title, rows }: { title: string; rows: ReactNode[] }) {
  return (
    <section className="flex w-full flex-col gap-0.5">
      <h3 className="px-[14px] text-[10.5px] font-semibold text-subtle-foreground uppercase">{title}</h3>
      <div className="flex w-full flex-col">
        {rows.map((row, index) => (
          <Fragment key={index}>
            {index === 0 ? null : <div className="h-px w-full bg-border" />}
            {row}
          </Fragment>
        ))}
      </div>
    </section>
  );
}

/** The label stack every row shares: a 13px title and, under it, its 11.5px line. */
function Labels({ title, detail, children }: { title: ReactNode; detail?: ReactNode; children?: ReactNode }) {
  return (
    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
      <span className="text-[13px] leading-none text-foreground">{title}</span>
      {detail === undefined ? null : <span className="text-[11.5px] text-subtle-foreground">{detail}</span>}
      {children}
    </span>
  );
}

/** The page's switch: 32×18, a 2px inset and a 14px thumb, drawn rather than focusable because its row is the target. */
function SwitchMark({ on }: { on: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        "flex h-[18px] w-8 shrink-0 items-center rounded-full p-0.5",
        on ? "justify-end bg-primary" : "justify-start bg-input",
      )}
    >
      <span className={cn("size-3.5 rounded-full", on ? "bg-primary-foreground" : "bg-knob")} />
    </span>
  );
}

/** A row that is a switch: the whole row flips it, and the switch itself is only drawn. */
function SwitchRow({
  label,
  detail,
  on,
  disabled,
  onToggle,
}: {
  label: string;
  detail?: string;
  on: boolean;
  disabled?: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      disabled={disabled}
      onClick={onToggle}
      className={cn(
        "flex w-full items-center justify-between gap-3 border border-transparent px-[14px] py-2 text-left outline-none transition-colors",
        disabled ? "cursor-default opacity-50" : "cursor-pointer hover:bg-accent focus-visible:border-ring",
      )}
    >
      <span className="flex min-w-0 flex-1 flex-col gap-[3px]">
        <span className="text-[13px] leading-none text-foreground">{label}</span>
        {detail === undefined ? null : <span className="text-[11.5px] text-subtle-foreground">{detail}</span>}
      </span>
      <SwitchMark on={on} />
    </button>
  );
}

/** A band inside a section: an uppercase label over a field, as the executable is drawn. */
function Band({ children }: { children: ReactNode }) {
  return <div className="flex w-full flex-col gap-1.5 px-[14px] py-2.5">{children}</div>;
}

/** The 11px line the old page used for notes and count lines. */
function Faint({ children, className }: { children: ReactNode; className?: string }) {
  return <p className={cn("px-[14px] text-[11px] text-subtle-foreground", className)}>{children}</p>;
}

/** A warning line: a provider's terms, a costly Claude setting, or models that would not load. */
function Warn({ children, className }: { children: ReactNode; className?: string }) {
  return <p className={cn("px-[14px] text-[11px] text-warning", className)}>{children}</p>;
}

// ---- the list -------------------------------------------------------------------------------------------------------

/** A harness whose settings have not arrived yet: named, and with nothing to flip. */
function PendingRow({ harness, name }: { harness: Harness; name: string }) {
  return (
    <div aria-busy className="flex w-full items-center px-[14px] py-3">
      <div className="flex min-w-0 flex-1 items-center">
        <span className="flex min-w-0 flex-1 flex-col gap-[3px]">
          <span className="flex items-center gap-2">
            <HarnessLogo harness={harness} size={15} className="text-subtle-foreground" />
            <span className="text-[13px] font-medium text-muted-foreground">{name}</span>
          </span>
          <span className="text-[11.5px] text-muted-foreground">Loading…</span>
        </span>
      </div>
      <Button variant="outline" size="xs" disabled>
        Configure
      </Button>
      <span className="pl-3">
        <SwitchMark on={false} />
      </span>
    </div>
  );
}

/** One harness's row: its mark and name, what it is doing, the models it offers and the way into its settings. */
function HarnessRow({
  config,
  name,
  onOpen,
  onToggle,
}: {
  config: HarnessConfig;
  name: string;
  onOpen: () => void;
  onToggle: () => void;
}) {
  const status = statusLine(config);
  const names = pickedNames(config);
  const showPicked = config.enabled && config.delegation.on && names.length > 0;
  return (
    <div className="flex w-full items-center px-[14px] py-3 transition-colors hover:bg-accent">
      <div
        role="button"
        tabIndex={0}
        aria-label={`Configure ${name}`}
        onClick={onOpen}
        onKeyDown={(event: KeyboardEvent) => {
          if (event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault();
          onOpen();
        }}
        className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 rounded-sm text-left outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        <span className="flex min-w-0 flex-1 flex-col gap-[3px]">
          <span className="flex items-center gap-2">
            <HarnessLogo
              harness={config.harness}
              size={15}
              className={config.enabled ? "text-primary" : "text-subtle-foreground"}
            />
            <span className={cn("text-[13px] font-medium", config.enabled ? "text-foreground" : "text-muted-foreground")}>
              {name}
            </span>
          </span>
          <span className={cn("text-[11.5px]", TONE[status.tone])}>{status.text}</span>
          {showPicked ? (
            <span className="overflow-hidden text-[11px] text-ellipsis whitespace-nowrap text-subtle-foreground">
              {names.join(" · ")}
            </span>
          ) : null}
          {config.warning !== null && config.delegation.on ? (
            <span className="text-[11px] text-warning">{config.warning}</span>
          ) : null}
        </span>
        <Button
          variant="outline"
          size="xs"
          onClick={(event) => {
            event.stopPropagation();
            onOpen();
          }}
          className="shrink-0"
        >
          Configure
        </Button>
      </div>
      <span className="pl-3">
        <button
          type="button"
          role="switch"
          aria-checked={config.enabled}
          aria-label={`${config.enabled ? "Disable" : "Enable"} ${name}`}
          onClick={onToggle}
          className="flex cursor-pointer items-center rounded-sm outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          <SwitchMark on={config.enabled} />
        </button>
      </span>
    </div>
  );
}

// ---- the detail -----------------------------------------------------------------------------------------------------

/** The models row: a 26px pill of the count and a chevron, with the picker below it. */
function ModelsRow({
  config,
  name,
  open,
  onOpen,
  onClose,
  onChanged,
}: {
  config: HarnessConfig;
  name: string;
  open: boolean;
  onOpen: () => void;
  onClose: () => void;
  onChanged: () => void;
}) {
  return (
    <div className="relative">
      <button
        type="button"
        aria-expanded={open}
        aria-label={`Choose ${name}'s models`}
        onClick={() => (open ? onClose() : onOpen())}
        className={cn(
          "flex w-full cursor-pointer items-center justify-between gap-3 border border-transparent px-[14px] py-2 text-left outline-none hover:bg-accent focus-visible:border-ring",
          open && "bg-row-active",
        )}
      >
        <Labels title="Models" detail={modelsDetail(config)} />
        <span className="flex h-[26px] shrink-0 items-center gap-1.5 text-[12.5px]">
          <span className="max-w-[220px] overflow-hidden text-ellipsis whitespace-nowrap text-primary">
            {modelsValue(config)}
          </span>
          <ChevronDown aria-hidden className="size-[10.5px] text-subtle-foreground" />
        </span>
      </button>
      {open ? (
        <HarnessModelsPicker
          harness={config.harness}
          name={name}
          picked={config.picked}
          onClose={onClose}
          onChanged={onChanged}
        />
      ) : null}
    </div>
  );
}

/** One declared adapter action: a check or a cross, its refusal under the label, and the trailing word. */
function FeatureRow({ feature }: { feature: HarnessConfig["features"][number] }) {
  return (
    <div className="flex w-full items-start gap-2.5 px-[14px] py-[7px]">
      {feature.available ? (
        <Check aria-hidden className="mt-px size-[13px] shrink-0 text-muted-foreground" />
      ) : (
        <X aria-hidden className="mt-px size-[13px] shrink-0 text-subtle-foreground" />
      )}
      <span className="flex min-w-0 flex-1 flex-col gap-[3px]">
        <span className="text-[12px] text-foreground">{feature.label}</span>
        {feature.reason === null ? null : <span className="text-[11px] text-subtle-foreground">{feature.reason}</span>}
      </span>
      <span className="text-[11px] text-subtle-foreground">{feature.status}</span>
    </div>
  );
}

/** A harness's own page: the breadcrumb back to the list, then its connection, delegation, models and adapter. */
function HarnessDetail({
  config,
  name,
  enabled,
  onBack,
  onChanged,
}: {
  config: HarnessConfig;
  name: string;
  /** The harnesses that are on now, which a switch writes back as a list. */
  enabled: Harness[];
  onBack: () => void;
  onChanged: () => void;
}) {
  const [picking, setPicking] = useState(false);
  const [executableDraft, setExecutableDraft] = useState<{ base: string; text: string } | null>(null);
  const [executableError, setExecutableError] = useState<string | null>(null);
  const [skillsDraft, setSkillsDraft] = useState<{ base: string; text: string } | null>(null);
  const [skillsError, setSkillsError] = useState<string | null>(null);
  const harness = config.harness;
  const claude = config.claude;
  const delegation = delegationView(config);

  const executable = claude?.executable ?? "";
  const executableText =
    executableDraft !== null && executableDraft.base === executable ? executableDraft.text : executable;
  const hiddenSkills = claude?.hiddenSkills ?? "";
  const skillsText = skillsDraft !== null && skillsDraft.base === hiddenSkills ? skillsDraft.text : hiddenSkills;

  const fail = (title: string) => (error: unknown) => {
    toast.error(title, { description: String(error) });
  };

  const write = (path: string, value: JsonValue, title?: string) => {
    void writeHarness(harness, path, value)
      .then(() => onChanged())
      .catch(fail(title ?? "That setting was not saved"));
  };

  const commitExecutable = () => {
    if (executableDraft === null) return;
    const next = executableDraft.text.trim();
    if (next === executable) {
      setExecutableError(null);
      return;
    }
    void writeHarness(harness, "claude_path", next === "" ? null : next)
      .then(() => {
        setExecutableError(null);
        onChanged();
      })
      .catch((error: unknown) => setExecutableError(String(error)));
  };

  const commitSkills = () => {
    if (skillsDraft === null) return;
    const next = skillsDraft.text.trim();
    if (next === hiddenSkills) {
      setSkillsError(null);
      return;
    }
    void writeHarness(harness, "limits", next)
      .then(() => {
        setSkillsError(null);
        onChanged();
      })
      .catch((error: unknown) => setSkillsError(String(error)));
  };

  const connection: ReactNode[] = [
    <SwitchRow
      key="enabled"
      label={`Enable ${name}`}
      detail="Make this harness available for new sessions"
      on={config.enabled}
      onToggle={() =>
        write("enabled_harnesses", toggledHarnesses(enabled, harness), `That harness was not changed`)
      }
    />,
  ];
  if (claude !== null) {
    connection.push(
      <Band key="executable">
        <span className="text-[10.5px] font-semibold text-subtle-foreground uppercase">Executable</span>
        <div className="flex flex-col gap-1">
          <Input
            aria-label="Claude executable"
            value={executableText}
            placeholder={claude.found ?? "not found"}
            onChange={(event) => setExecutableDraft({ base: executable, text: event.target.value })}
            onBlur={commitExecutable}
            onKeyDown={(event) => {
              if (event.key !== "Enter") return;
              event.preventDefault();
              event.currentTarget.blur();
            }}
            className="h-7 text-[12px]"
          />
          {executableError === null ? null : <p className="text-[11px] text-destructive">{executableError}</p>}
        </div>
      </Band>,
    );
  }

  const delegationRows: ReactNode[] = [
    <SwitchRow
      key="delegation"
      label="Allow cross-harness subagents"
      detail={delegation.detail}
      on={delegation.on}
      disabled={delegation.disabled}
      onToggle={() => write(delegationPath(harness), !delegation.on)}
    />,
  ];
  if (config.warning !== null) {
    delegationRows.push(
      <div key="warning" className="px-[14px] pb-2">
        <Warn className="px-0">{config.warning}</Warn>
      </div>,
    );
  }

  const models: ReactNode[] = [
    <ModelsRow
      key="models"
      config={config}
      name={name}
      open={picking}
      onOpen={() => setPicking(true)}
      onClose={() => setPicking(false)}
      onChanged={onChanged}
    />,
  ];
  if (config.problem !== null) {
    models.push(
      <div key="models-error" className="px-[14px] pb-2">
        <Warn className="px-0">
          Couldn't load {name}'s models: {config.problem}
        </Warn>
      </div>,
    );
  }

  const claudeRows: ReactNode[] = claude === null ? [] : [
    <SwitchRow
      key="chrome"
      label="Claude in Chrome"
      detail="Start new sessions with browser integration"
      on={claude.chrome}
      onToggle={() => write("chrome_default", !claude.chrome)}
    />,
    <Band key="skills">
      <span className="text-[13px] text-foreground">Hidden skills</span>
      <p className="text-[11px] text-subtle-foreground">
        Comma-separated names. Claude Code’s settings.json takes precedence.
      </p>
      <div className="flex flex-col gap-1">
        <Input
          aria-label="Hidden skills"
          value={skillsText}
          placeholder="none, e.g. dataviz, claude-api"
          onChange={(event) => setSkillsDraft({ base: hiddenSkills, text: event.target.value })}
          onBlur={commitSkills}
          onKeyDown={(event) => {
            if (event.key !== "Enter") return;
            event.preventDefault();
            event.currentTarget.blur();
          }}
          className="h-7 text-[12px]"
        />
        {skillsError === null ? null : <p className="text-[11px] text-destructive">{skillsError}</p>}
      </div>
    </Band>,
    ...claude.costly.map((found) => (
      <div key={`costly-${found.name}`} className="px-[14px]">
        <Warn className="px-0">
          {found.name} is set in {found.source}. {found.effect}
        </Warn>
      </div>
    )),
  ];

  return (
    <div className="mt-3 flex flex-col gap-4">
      <header className="flex flex-col gap-2 px-[14px]">
        <div className="-ml-2 flex items-center gap-1 text-[12px] text-subtle-foreground">
          <Button
            variant="ghost"
            size="xs"
            aria-label="Back to Harnesses"
            onClick={onBack}
            className="h-[22px] gap-1 px-2 text-[11.5px] font-medium text-subtle-foreground hover:bg-secondary-hover"
          >
            <ArrowLeft aria-hidden />
            Harnesses
          </Button>
          <span>/</span>
          <span className="pl-1 text-muted-foreground">{name}</span>
        </div>
        <div className="flex items-center gap-[9px]">
          <HarnessLogo harness={harness} size={17} className="text-primary" />
          <h2 className="text-[17px] font-semibold text-foreground">{name}</h2>
        </div>
        <p className="text-[12px] text-muted-foreground">Models, subagents, and settings for {name}.</p>
      </header>

      <div className="flex w-full flex-col gap-5">
        <Group title="Connection" rows={connection} />
        <Group title="Delegation" rows={delegationRows} />
        <Group title="Models" rows={models} />
        {claudeRows.length === 0 ? null : <Group title="Claude Code" rows={claudeRows} />}
        <div className="flex w-full flex-col gap-2">
          <Group title="Adapter features" rows={config.features.map((feature) => <FeatureRow key={feature.label} feature={feature} />)} />
          <Faint>
            Reported by the adapter. Availability can also depend on session commands, authentication and your
            settings.
          </Faint>
        </div>
      </div>
    </div>
  );
}

// ---- the page -------------------------------------------------------------------------------------------------------

/**
 * Settings → Harnesses: which adapters run, what each one offers, and what a new session starts with. The host holds
 * every rule (`workers/harnesses.rs`); this page names them and draws them.
 */
export function HarnessSection() {
  const settings = useAppStore((state) => state.settings);
  const infos = useAppStore((state) => state.harnesses);
  const [open, setOpen] = useState<Harness | null>(null);
  const [configs, setConfigs] = useState<Partial<Record<Harness, HarnessConfig>>>({});
  const [failure, setFailure] = useState<string | null>(null);
  const [reloads, setReloads] = useState(0);

  const known: Harness[] = infos.length > 0 ? infos.map((info) => info.harness) : [...HARNESSES];
  const key = known.join(",");

  // Opening the page asks each harness for its models again, as the old app did, so a sign-in or an update made
  // since the host started shows here.
  useEffect(() => {
    refreshHarnesses().catch((error: unknown) => setFailure(String(error)));
  }, []);

  // Every harness's page reads one answer each, and every write asks for them again: the host holds the rules. A new
  // `harnesses` event (a model lookup finished) reads them again too.
  useEffect(() => {
    let live = true;
    const ids = key.split(",").filter((id): id is Harness => (HARNESSES as readonly string[]).includes(id));
    void Promise.all(ids.map((harness) => readHarness(harness)))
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
  }, [key, reloads, infos]);

  const reload = () => setReloads((count) => count + 1);

  const enabled = known.filter((harness) => configs[harness]?.enabled === true);
  const nameOf = (harness: Harness) => harnessLabel(harness, infos.find((info) => info.harness === harness));

  const flipEnabled = (harness: Harness) => {
    if (configs[harness] === undefined) return;
    void writeHarness(harness, "enabled_harnesses", toggledHarnesses(enabled, harness))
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
        onBack={() => setOpen(null)}
        onChanged={reload}
      />
    );
  }

  // ---- what a new session starts with, and where its titles come from (the old app keeps these on General) --------

  const defaultHarness = settingChoice<Harness>(settings, "harness", known, known[0] ?? "claude");
  const info = infos.find((candidate) => candidate.harness === defaultHarness);
  const modelStored = settingText(settings, "new_session.model");
  const modelValue = modelStored === "" ? MODEL_DEFAULT : `${defaultHarness}:${modelStored}`;
  const modelChoicesForHarness = withStored(modelChoices(info), modelValue);
  const effortStored = settingChoice<Effort | typeof MODEL_DEFAULT>(
    settings,
    "new_session.effort",
    [...EFFORTS, MODEL_DEFAULT],
    MODEL_DEFAULT,
  );
  const efforts = info !== undefined && info.efforts.length > 0 ? info.efforts : EFFORTS;
  const permissionStored = settingChoice<string>(
    settings,
    "new_session.permission_mode",
    [...PERMISSIONS, MODEL_DEFAULT],
    MODEL_DEFAULT,
  );
  const permissions = info !== undefined && info.permissions.length > 0 ? info.permissions : PERMISSIONS;
  const generationValue = storedModel(settings, "text_generation_model");
  const generationChoices = [
    { value: MODEL_DEFAULT, label: "Local summary" },
    ...withStored(
      allModelChoices(infos.filter((candidate) => candidate.enabled)),
      generationValue,
    ),
  ];
  const writeModel = (value: string) => {
    if (value === MODEL_DEFAULT) {
      writeSetting("new_session.model", null);
      return;
    }
    const at = value.indexOf(":");
    writeSetting("new_session.model", at === -1 ? value : value.slice(at + 1));
  };

  return (
    <div className="mt-3 flex flex-col gap-3">
      <div className="flex flex-col gap-3">
        <Group
          title="Connected harnesses"
          rows={known.map((harness) => {
            const config = configs[harness];
            const name = nameOf(harness);
            return config === undefined ? (
              <PendingRow key={harness} harness={harness} name={name} />
            ) : (
              <HarnessRow
                key={harness}
                config={config}
                name={name}
                onOpen={() => setOpen(harness)}
                onToggle={() => flipEnabled(harness)}
              />
            );
          })}
        />
        <Faint>Click any harness to choose its models and configure how it behaves.</Faint>
        {failure === null ? null : (
          <Warn className="pb-1">Couldn't read the harness settings: {failure}</Warn>
        )}
      </div>

      <SettingsSection title="New session defaults">
        <SettingRow
          label="Harness"
          description="What a session started from Home runs in."
          control={
            <SettingSelect
              label="Default harness"
              value={defaultHarness}
              choices={known.map((harness) => ({
                value: harness,
                label: harnessLabel(harness, infos.find((candidate) => candidate.harness === harness)),
              }))}
              onPick={(next) => writeSetting("harness", next)}
            />
          }
        />
        <SettingRow
          label="Model"
          description="Leave it on the harness default to let the adapter choose."
          control={
            <SettingSelect
              label="Default model"
              value={modelValue}
              choices={[{ value: MODEL_DEFAULT, label: "Harness default" }, ...modelChoicesForHarness]}
              onPick={writeModel}
            />
          }
        />
        <SettingRow
          label="Effort"
          description="Reasoning depth for a new session."
          control={
            <SettingSelect
              label="Default effort"
              value={effortStored}
              choices={[
                { value: MODEL_DEFAULT, label: "Harness default" },
                ...efforts.map((effort) => ({ value: effort, label: effortLabel(effort) })),
              ]}
              onPick={(next) => writeSetting("new_session.effort", next === MODEL_DEFAULT ? null : next)}
            />
          }
        />
        <SettingRow
          label="Permission mode"
          description="How tool calls and file edits are approved."
          control={
            <SettingSelect
              label="Default permission mode"
              value={permissionStored}
              choices={[
                { value: MODEL_DEFAULT, label: "Harness default" },
                ...permissions.map((permission) => ({ value: permission, label: permissionLabel(permission) })),
              ]}
              onPick={(next) => writeSetting("new_session.permission_mode", next === MODEL_DEFAULT ? null : next)}
            />
          }
        />
      </SettingsSection>

      <SettingsSection
        title="Text generation"
        footnote="Session titles and commit messages come from this model. Local summary keeps them on the host."
      >
        <SettingRow
          label="Model"
          control={
            <SettingSelect
              label="Text generation model"
              value={generationValue}
              choices={generationChoices}
              onPick={(next) => {
                writeSetting("text_generation_model", decodeModel(next));
              }}
            />
          }
        />
      </SettingsSection>
    </div>
  );
}
