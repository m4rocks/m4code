import { ArrowLeft, Check } from "lucide-react";
import { useState } from "react";

import type { Effort } from "@/protocol/Effort";
import type { Harness } from "@/protocol/Harness";
import type { HarnessInfo } from "@/protocol/HarnessInfo";
import type { Permission } from "@/protocol/Permission";
import type { JsonValue } from "@/protocol/serde_json/JsonValue";
import { cn } from "@/lib/utils";
import { useAppStore } from "@/runtime/store";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { Input } from "@/ui/input";
import { Switch } from "@/ui/switch";

import { HarnessLogo } from "./HarnessLogo";
import {
  HARNESSES,
  MODEL_DEFAULT,
  PERMISSIONS,
  allModelChoices,
  decodeModel,
  effortLabel,
  enabledHarnesses,
  harnessLabel,
  modelChoices,
  permissionLabel,
  settingChoice,
  settingFlag,
  settingText,
  storedModel,
  toggleHarness,
} from "./settings.logic";
import { SettingRow, SettingSelect, SettingsSection } from "./rows";
import { writeSetting } from "./writer";

const EFFORTS: readonly Effort[] = ["low", "medium", "high", "xhigh", "max"];

/** A model no harness reports any more would leave the picker on nothing; keep it visible as its own entry. */
function withStored(choices: { value: string; label: string }[], stored: string) {
  if (stored === MODEL_DEFAULT) return choices;
  if (choices.some((choice) => choice.value === stored)) return choices;
  return [{ value: stored, label: stored }, ...choices];
}

/** The setting that lets a harness delegate to the others, and be delegated to: one switch per provider. */
function delegationPath(harness: Harness): string {
  return harness === "claude" ? "claude_subagents.cross_harness" : `custom_subagents.${harness}_cross_harness`;
}

/** The adapter's own list of what it can do, in the words the settings page uses. */
const FEATURES: Record<string, string> = {
  rewind: "Rewind to an earlier message",
  fork: "Fork a session from a message",
  compaction: "Compaction",
  textGeneration: "Writes titles, commit messages and summaries",
  subagents: "Starts subagents",
  usage: "Reports usage limits",
  images: "Reads images and attachments",
  steering: "Steers a running turn",
};

function statusLine(info: HarnessInfo, enabled: boolean, settings: JsonValue | null): string {
  if (!enabled) return "Disabled";
  const models = info.models.length;
  const count = models === 0 ? "" : models === 1 ? " · 1 model" : ` · ${models} models`;
  const delegation = settingFlag(settings, delegationPath(info.harness), false)
    ? "cross-harness subagents on"
    : "cross-harness subagents off";
  return `Enabled${count} · ${delegation}`;
}

/** A harness's row: its mark, what it is doing, and the two ways in — Configure, or the switch. */
function HarnessRow({
  info,
  enabled,
  settings,
  onOpen,
  onToggle,
}: {
  info: HarnessInfo;
  enabled: boolean;
  settings: JsonValue | null;
  onOpen: () => void;
  onToggle: () => void;
}) {
  const status = statusLine(info, enabled, settings);
  return (
    <div className="flex items-center gap-3 px-3 py-2.5 transition-colors hover:bg-row-hover">
      <button
        type="button"
        onClick={onOpen}
        className="flex min-w-0 flex-1 items-center gap-2.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
      >
        <HarnessLogo
          harness={info.harness}
          className={enabled ? "text-foreground" : "text-subtle-foreground"}
        />
        <span className="flex min-w-0 flex-col gap-0.5">
          <span
            className={cn(
              "truncate text-[13px] font-medium",
              enabled ? "text-foreground" : "text-muted-foreground",
            )}
          >
            {info.name}
          </span>
          <span
            className={cn(
              "truncate text-[11.5px]",
              !enabled
                ? "text-subtle-foreground"
                : info.problem === null
                  ? "text-muted-foreground"
                  : "text-warning",
            )}
          >
            {info.problem === null ? status : `Enabled · ${info.problem}`}
          </span>
        </span>
      </button>
      <Button variant="outline" size="xs" onClick={onOpen} className="shrink-0">
        Configure
      </Button>
      <Switch aria-label={`Enable ${info.name}`} checked={enabled} onCheckedChange={onToggle} />
    </div>
  );
}

/** A path setting: committed on Enter or when the field loses focus, cleared by an empty value. */
function PathField({ label, value }: { label: string; value: string }) {
  const [draft, setDraft] = useState(value);
  const commit = () => {
    if (draft.trim() === value) return;
    writeSetting("claude_path", draft.trim() === "" ? null : draft.trim());
  };
  return (
    <Input
      aria-label={label}
      value={draft}
      placeholder="claude on the PATH"
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          commit();
        }
      }}
      className="h-8"
    />
  );
}

function HarnessDetail({ info, onBack }: { info: HarnessInfo; onBack: () => void }) {
  const settings = useAppStore((state) => state.settings);
  const harnesses = useAppStore((state) => state.harnesses);
  const enabledList = enabledHarnesses(settings, harnesses.map((candidate) => candidate.harness));
  const enabled = enabledList.includes(info.harness);
  const features = info.capabilities.filter((name) => FEATURES[name] !== undefined);

  return (
    <div>
      <Button variant="ghost" size="xs" onClick={onBack} className="mt-2 text-muted-foreground">
        <ArrowLeft aria-hidden />
        Harnesses
      </Button>

      <div className="mt-3 flex items-center gap-2.5 px-1">
        <HarnessLogo
          harness={info.harness}
          className={enabled ? "text-foreground" : "text-subtle-foreground"}
        />
        <h3 className="text-sm font-medium text-foreground">{info.name}</h3>
        {info.problem === null ? null : (
          <Badge variant="outline" className="text-warning">
            cannot run
          </Badge>
        )}
      </div>

      <SettingsSection title="Connection">
        <SettingRow
          label={`Enable ${info.name}`}
          description="Make this harness available for new sessions."
          control={
            <Switch
              aria-label={`Enable ${info.name} from its settings`}
              checked={enabled}
              onCheckedChange={() =>
                writeSetting("enabled_harnesses", toggleHarness(enabledList, info.harness))
              }
            />
          }
        />
        {info.harness === "claude" ? (
          <SettingRow
            label="Executable"
            description="The claude CLI this host starts. Leave it empty to use the one on the PATH."
          >
            <PathField label="Claude executable" value={settingText(settings, "claude_path")} />
          </SettingRow>
        ) : null}
      </SettingsSection>

      <SettingsSection title="Delegation">
        <SettingRow
          label="Allow cross-harness subagents"
          description="Let other harnesses call this one, and let this harness call others."
          control={
            <Switch
              aria-label={`Allow cross-harness subagents from ${info.name}`}
              checked={settingFlag(settings, delegationPath(info.harness), false)}
              onCheckedChange={(next) => writeSetting(delegationPath(info.harness), next)}
            />
          }
        />
      </SettingsSection>

      <SettingsSection
        title="Adapter features"
        footnote="Reported by the adapter. What it can do also depends on its sign-in and your settings."
      >
        {features.length === 0 ? (
          <SettingRow label="Nothing reported yet" description="The adapter answers on its first session." />
        ) : (
          features.map((name) => (
            <div key={name} className="flex items-start gap-2 px-3 py-1.5">
              <Check aria-hidden className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
              <span className="min-w-0 text-xs leading-5 text-foreground">{FEATURES[name]}</span>
            </div>
          ))
        )}
      </SettingsSection>
    </div>
  );
}

/** Settings → Harnesses: which adapters run, and what a new session starts with. */
export function HarnessSection() {
  const settings = useAppStore((state) => state.settings);
  const harnesses = useAppStore((state) => state.harnesses);
  const [open, setOpen] = useState<Harness | null>(null);

  const known: Harness[] = harnesses.length > 0 ? harnesses.map((info) => info.harness) : [...HARNESSES];
  const enabled = enabledHarnesses(settings, known);
  const opened = harnesses.find((info) => info.harness === open);

  const defaultHarness = settingChoice<Harness>(settings, "harness", known, known[0] ?? "claude");
  const info = harnesses.find((candidate) => candidate.harness === defaultHarness);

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

  const permissionStored = settingChoice<Permission | typeof MODEL_DEFAULT>(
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
      allModelChoices(harnesses.filter((candidate) => candidate.enabled)),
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

  if (opened !== undefined) {
    return <HarnessDetail info={opened} onBack={() => setOpen(null)} />;
  }

  return (
    <div>
      <SettingsSection
        title="Connected harnesses"
        footnote="Click any harness to choose its models and configure how it behaves."
      >
        {harnesses.length === 0 ? (
          <SettingRow label="No harness has answered yet" description="The host reports them with its first frame." />
        ) : (
          harnesses.map((candidate) => (
            <HarnessRow
              key={candidate.harness}
              info={candidate}
              enabled={enabled.includes(candidate.harness)}
              settings={settings}
              onOpen={() => setOpen(candidate.harness)}
              onToggle={() => writeSetting("enabled_harnesses", toggleHarness(enabled, candidate.harness))}
            />
          ))
        )}
      </SettingsSection>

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
                label: harnessLabel(harness, harnesses.find((candidate) => candidate.harness === harness)),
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
              choices={[
                { value: MODEL_DEFAULT, label: "Harness default" },
                ...modelChoicesForHarness,
              ]}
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
              onPick={(next) =>
                writeSetting("new_session.effort", next === MODEL_DEFAULT ? null : next)
              }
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
                ...permissions.map((permission) => ({
                  value: permission,
                  label: permissionLabel(permission),
                })),
              ]}
              onPick={(next) =>
                writeSetting("new_session.permission_mode", next === MODEL_DEFAULT ? null : next)
              }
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
                const picked = decodeModel(next);
                writeSetting("text_generation_model", picked);
              }}
            />
          }
        />
      </SettingsSection>
    </div>
  );
}
