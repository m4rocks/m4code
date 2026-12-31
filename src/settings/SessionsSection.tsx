import { useCallback, useEffect, useRef, useState } from "react";
import { XIcon } from "lucide-react";
import { toast } from "sonner";

import { cacheBudget, setCacheBudget } from "@/runtime/relay";
import { modelEfforts } from "@/composer/controls.logic";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { ModelPicker, modelCatalog, type PickerModel } from "@/components/ModelPicker";
import { messageOf } from "@/lib/errors";
import { config as intelligenceConfig, DEFAULTS as INTELLIGENCE, path as intelligencePath, type Config as IntelligenceConfig } from "@/intelligence/config";
import { HARNESSES, harnessLabel } from "@/lib/harness";
import { cn } from "@/lib/utils";
import type { Effort } from "@/protocol/Effort";
import type { Harness } from "@/protocol/Harness";
import type { HarnessInfo } from "@/protocol/HarnessInfo";
import type { LimitPolicy } from "@/protocol/LimitPolicy";
import type { Permission } from "@/protocol/Permission";
import type { JsonValue } from "@/protocol/serde_json/JsonValue";
import { activeSessionHostId, api } from "@/runtime/api";
import { evictCachedThread } from "@/runtime/details";
import { orderEnvironments, removeThreadOptimistic, useAppStore } from "@/runtime/store";
import { Button } from "@/ui/button";
import { Slider } from "@/ui/slider";

import { FlagRow, SelectRow, SettingNumber, SettingRow, SettingsSection, SwitchRow } from "./rows";
import {
  MODEL_DEFAULT,
  PERMISSIONS,
  effortLabel,
  followUpSetting,
  permissionLabel,
  readSetting,
  settingChoice,
  COMPACT_K,
  compactThresholdK,
  settingFlag,
  settingText,
} from "./settings.logic";
import { useModelSetting } from "./useModelSetting";
import { writeSetting, writeSettings } from "./writer";

const EFFORTS: readonly Effort[] = ["low", "medium", "high", "xhigh", "max"];

type LimitKind = LimitPolicy["kind"];

/** What happens when a usage window runs out (D48), one choice for every session. */
const LIMITS: Record<LimitKind, { label: string; hint: string }> = {
  pause: { label: "Pause", hint: "The turn stops and waits for you when the window runs out." },
  autoResume: { label: "Auto-resume", hint: "The turn resumes by itself once the window reopens." },
  handoff: { label: "Hand off", hint: "Another harness takes the turn over with the conversation so far." },
};

/** Hands off to the first harness that can actually run, so picking it chooses something workable. */
function handoffPolicy(harnesses: HarnessInfo[]): LimitPolicy | null {
  const runnable =
    harnesses.find((info) => info.enabled && info.problem === null) ??
    harnesses.find((info) => info.enabled) ??
    harnesses[0];
  return runnable === undefined ? null : { kind: "handoff", harness: runnable.harness, model: null };
}

/** The agent's own default, then what it offers; a stored value it does not offer stays listed, and says so. */
function choicesOf<T extends string>(stored: T | typeof MODEL_DEFAULT, offered: readonly T[], labelOf: (value: T) => string) {
  return [
    { value: MODEL_DEFAULT, label: "Agent default" },
    ...(stored !== MODEL_DEFAULT && !offered.includes(stored) ? [{ value: stored, label: `${labelOf(stored)} (not supported)` }] : []),
    ...offered.map((value) => ({ value, label: labelOf(value) })),
  ];
}

/** A setting that is a model, with the shared model picker. */
function ModelRow({ label, name, description, picker, reset, resetLabel, className }: {
  label: string;
  /** What the picker is called. */
  name: string;
  description?: string;
  picker: PickerModel;
  reset: (() => void) | undefined;
  resetLabel: string;
  className?: string;
}) {
  return (
    <SettingRow
      label={label}
      description={description}
      onReset={reset}
      resetLabel={resetLabel}
      control={
        <ModelPicker
          picker={picker}
          side="bottom"
          align="end"
          modal
          ariaLabel={name}
          className={cn("min-w-40 max-sm:col-span-full max-sm:w-full", className)}
        />
      }
    />
  );
}

/** How long a closed session must stay closed before the Closing section offers to sweep it away. */
const OLD_CLOSED_DAYS = 30;

/** Permanently delete closed sessions older than thirty days, subagents and history included, after asking. */
function DeleteOldClosedRow({ hostId }: { hostId: string | null }) {
  const [count, setCount] = useState<number | null>(null);
  /** The count the open confirmation freezes, so a background recount cannot change what the reader agreed to. */
  const [asking, setAsking] = useState<number | null>(null);
  const [deleting, setDeleting] = useState(false);
  const requestRef = useRef(0);

  const refreshCount = useCallback(async (targetHostId: string | null) => {
    const request = ++requestRef.current;
    try {
      const result = await api.deleteOldThreads(OLD_CLOSED_DAYS, true, targetHostId);
      if (request === requestRef.current) setCount(result.count);
    } catch {
      if (request === requestRef.current) setCount(null);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    const request = ++requestRef.current;
    void api
      .deleteOldThreads(OLD_CLOSED_DAYS, true, hostId)
      .then((result) => {
        if (!cancelled && request === requestRef.current) setCount(result.count);
      })
      .catch(() => {
        if (!cancelled && request === requestRef.current) setCount(null);
      });
    return () => {
      cancelled = true;
      // Discard any late answer for this host once the row goes away.
      requestRef.current += 1;
    };
  }, [hostId]);

  const removeOld = async (targetHostId: string | null, expected: number) => {
    setDeleting(true);
    try {
      const result = await api.deleteOldThreads(OLD_CLOSED_DAYS, false, targetHostId);
      const host = targetHostId ?? activeSessionHostId();
      for (const id of result.deleted) {
        // Only drop the copy this host owns: another host may have a live session with the same id.
        if (host === null || useAppStore.getState().threadHosts[id] !== host) continue;
        evictCachedThread(id);
        removeThreadOptimistic(id);
      }
      if (result.count < expected) {
        toast.warning(`Deleted ${result.count} of ${expected}; ${expected - result.count} could not be stopped`);
      } else {
        toast.success(
          result.count === 0
            ? "No old closed sessions to delete"
            : result.count === 1
              ? "Deleted 1 old closed session"
              : `Deleted ${result.count} old closed sessions`,
        );
      }
    } catch (cause) {
      toast.error("Could not delete old closed sessions", { description: messageOf(cause) });
    }
    await refreshCount(targetHostId);
    setDeleting(false);
  };

  const unknown = count === null;
  const sessions = count ?? 0;
  const word = sessions === 1 ? "session" : "sessions";
  const description =
    count === null
      ? "Permanently delete closed sessions older than 30 days (including their subagents and history)."
      : count === 0
        ? "No closed sessions older than 30 days."
        : `${count} closed ${word} ${count === 1 ? "is" : "are"} older than 30 days.`;

  return (
    <>
      <SettingRow
        label="Delete old closed sessions"
        description={description}
        control={
          <Button
            type="button"
            variant="destructive"
            size="compact"
            disabled={deleting || (!unknown && sessions === 0)}
            onFocus={() => void refreshCount(hostId)}
            onClick={() => {
              if (count === null) {
                toast.error("Could not check for old closed sessions", {
                  description: "The session count is unavailable right now. Try again.",
                });
                void refreshCount(hostId);
              } else {
                setAsking(count);
              }
            }}
          >
            {deleting ? "Deleting…" : sessions > 0 ? `Delete ${sessions} ${word}` : "Delete old sessions"}
          </Button>
        }
      />
      {asking !== null ? (
        <ConfirmDialog
          title="Delete old closed sessions?"
          action={`Delete ${asking} ${asking === 1 ? "session" : "sessions"}`}
          variant="destructive"
          onConfirm={() => {
            const expected = asking;
            setAsking(null);
            if (expected !== null) void removeOld(hostId, expected);
          }}
          onCancel={() => setAsking(null)}
        >
          Permanently delete {asking} closed {asking === 1 ? "session" : "sessions"} older than 30 days, including their
          subagents and history. This cannot be undone.
        </ConfirmDialog>
      ) : null}
    </>
  );
}

/**
 * Settings → Sessions: what a new session starts with, how a running one takes messages, thinks and keeps its context,
 * what happens near and at a usage limit, the models that name things, and how finished turns went.
 */
export function SessionsSection() {
  const [budget, setBudget] = useState(cacheBudget);
  const settings = useAppStore((state) => state.settings);
  const infos = useAppStore((state) => state.harnesses);
  // Settings scopes Sessions to the primary host (falling back to the first connected one), so pin every count and
  // delete to that same host instead of letting the active session's host decide at call time.
  const scopedHostId = useAppStore((state) => state.primaryHostId ?? orderEnvironments(state.environments)[0]?.id ?? null);
  const hostId = scopedHostId ?? activeSessionHostId();
  const known: Harness[] = infos.length > 0 ? infos.map((info) => info.harness) : [...HARNESSES];

  const defaultHarness = settingChoice<Harness>(settings, "harness", known, known[0] ?? "claude");
  const info = infos.find((candidate) => candidate.harness === defaultHarness);
  const modelStored = settingText(settings, "new_session.model");
  const effortStored = settingChoice<Effort | typeof MODEL_DEFAULT>(
    settings,
    "new_session.effort",
    [...EFFORTS, MODEL_DEFAULT],
    MODEL_DEFAULT,
  );
  const efforts = info !== undefined ? modelEfforts(info, modelStored) : EFFORTS;
  const permissionStored = settingChoice<Permission | typeof MODEL_DEFAULT>(
    settings,
    "new_session.permission_mode",
    [...PERMISSIONS, MODEL_DEFAULT],
    MODEL_DEFAULT,
  );
  const permissions = info !== undefined && info.permissions.length > 0 ? info.permissions : PERMISSIONS;

  const newSessionPickerModel: PickerModel = {
    models: modelCatalog(infos),
    selected: {
      harness: infos.length > 0 || modelStored !== "" ? defaultHarness : null,
      model: modelStored === "" ? null : modelStored,
    },
    modelName:
      modelStored === ""
        ? "Agent default"
        : (info?.models.find((model) => model.id === modelStored)?.name ?? modelStored),
    effortName: null,
    defaultOption: {
      label: "Agent default",
      selected: modelStored === "",
      onPick: () => writeSetting("new_session.model", null),
    },
    onPickModel: (choice) => {
      const next = infos.find((candidate) => candidate.harness === choice.harness);
      const updates: Array<[string, JsonValue]> = [
        ["harness", choice.harness],
        ["new_session.model", choice.id],
      ];
      if (next && effortStored !== MODEL_DEFAULT && !modelEfforts(next, choice.id).includes(effortStored)) {
        updates.push(["new_session.effort", null]);
      }
      if (
        next &&
        next.permissions.length > 0 &&
        permissionStored !== MODEL_DEFAULT &&
        !next.permissions.includes(permissionStored)
      ) {
        updates.push(["new_session.permission_mode", null]);
      }
      writeSettings(updates);
    },
    thinking: null,
  };

  const generation = useModelSetting("text_generation_model", "Local summary");
  const architecture = useModelSetting("architecture_model", null);

  const rawCloseNudge = readSetting(settings, "close_nudge_models");
  const closeNudgeModels = Array.isArray(rawCloseNudge)
    ? rawCloseNudge.filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
    : [];
  const allCatalogModels = modelCatalog(infos);
  const closeNudgePicker: PickerModel = {
    models: allCatalogModels.filter((candidate) => !closeNudgeModels.includes(`${candidate.harness}:${candidate.id}`)),
    selected: { harness: null, model: null },
    modelName: "Add model",
    effortName: null,
    onPickModel: (choice) => {
      const key = `${choice.harness}:${choice.id}`;
      if (!closeNudgeModels.includes(key)) writeSetting("close_nudge_models", [...closeNudgeModels, key]);
    },
    thinking: null,
  };
  const labelForCloseNudge = (key: string) => {
    const sep = key.indexOf(":");
    if (sep < 0) return key;
    const h = key.slice(0, sep) as Harness;
    const id = key.slice(sep + 1);
    const found = allCatalogModels.find((candidate) => candidate.harness === h && candidate.id === id);
    return found !== undefined ? `${found.name} (${harnessLabel(h)})` : key;
  };

  const threshold = compactThresholdK(settings);
  const auto = intelligenceConfig(settings);
  const saveAuto = (patch: Partial<IntelligenceConfig>) => writeSetting(intelligencePath, { ...auto, ...patch });
  const limit = (readSetting(settings, "limit_policy") as LimitPolicy | null) ?? { kind: "pause" };
  const pickLimit = (kind: LimitKind) => {
    const policy = kind === "handoff" ? handoffPolicy(infos) : { kind };
    if (policy !== null) writeSetting("limit_policy", policy);
  };

  return (
    <div>
      <SettingsSection title="New sessions">
        <ModelRow
          label="Model"
          name="Default model"
          description="Agent default leaves the choice to the agent."
          picker={newSessionPickerModel}
          reset={modelStored !== "" ? () => writeSetting("new_session.model", null) : undefined}
          resetLabel="Revert default model to default"
          className="bg-background dark:bg-background"
        />
        <SelectRow
          label="Thinking level"
          name="Default thinking level"
          description="How long the model thinks before it answers."
          value={effortStored}
          fallback={MODEL_DEFAULT}
          choices={choicesOf(effortStored, efforts, effortLabel)}
          onPick={(next) => writeSetting("new_session.effort", next === MODEL_DEFAULT ? null : next)}
        />
        <SelectRow
          label="Permission mode"
          name="Default permission mode"
          description="What the agent may do without asking you."
          value={permissionStored}
          fallback={MODEL_DEFAULT}
          choices={choicesOf(permissionStored, permissions, permissionLabel)}
          onPick={(next) => writeSetting("new_session.permission_mode", next === MODEL_DEFAULT ? null : next)}
        />
      </SettingsSection>

      <SettingsSection title="While a session runs">
        <SelectRow
          label="Messages sent while the agent works"
          name="While the agent is working"
          description="Steer reaches the agent mid-turn. Queue waits for it to finish. Cmd/Ctrl+Enter does the other one."
          value={followUpSetting(settings)}
          fallback="steer"
          choices={[
            { value: "queue", label: "Queue" },
            { value: "steer", label: "Steer" },
          ]}
          onPick={(next) => writeSetting("follow_up", next)}
        />
        <FlagRow
          settings={settings}
          path="auto_compact"
          label="Auto-compact"
          description="Summarise a long conversation between turns to free up context."
        />
        {settingFlag(settings, "auto_compact", true) ? (
          <SettingRow
            label="Auto-compact at"
            description="In thousands of tokens."
            onReset={threshold !== COMPACT_K.default ? () => writeSetting("auto_compact_k", COMPACT_K.default) : undefined}
            control={
              <SettingNumber
                label="Auto-compact threshold in thousands of tokens"
                value={threshold}
                min={COMPACT_K.min}
                max={COMPACT_K.max}
                suffix="k tokens"
                onCommit={(next) => writeSetting("auto_compact_k", next)}
              />
            }
          />
        ) : null}
        <FlagRow
          settings={settings}
          path="idle_compact"
          label="Compact when idle"
          description="Summarise an unused session just before its cache expires. Uses some tokens and can lose detail."
        />
        <SettingRow
          label="Close nudging"
          description="Extra nudges for smaller models: restart once on failed edits or loops, and remind to verify code edits."
          onReset={closeNudgeModels.length > 0 ? () => writeSetting("close_nudge_models", []) : undefined}
          resetLabel="Clear close nudging models"
          control={
            <ModelPicker
              picker={closeNudgePicker}
              side="bottom"
              align="end"
              modal
              ariaLabel="Add model for close nudging"
              className="min-w-40 max-sm:col-span-full max-sm:w-full bg-background dark:bg-background"
            />
          }
        >
          {closeNudgeModels.length > 0 ? (
            <div className="flex flex-wrap gap-1.5 pt-2">
              {closeNudgeModels.map((key) => (
                <span
                  key={key}
                  className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/50 pl-2 pr-1 py-0.5 text-xs text-foreground"
                >
                  <span>{labelForCloseNudge(key)}</span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="compact"
                    aria-label={`Remove ${labelForCloseNudge(key)}`}
                    onClick={() => writeSetting("close_nudge_models", closeNudgeModels.filter((item) => item !== key))}
                  >
                    <XIcon className="size-3" />
                  </Button>
                </span>
              ))}
            </div>
          ) : null}
        </SettingRow>
      </SettingsSection>

      <SettingsSection title="Closing">
        <FlagRow
          settings={settings}
          path="auto_close_github"
          label="Close the session when all GitHub items close"
          description="The agent gets one last turn to clean up first."
        />
        <FlagRow
          settings={settings}
          path="remove_merged_worktrees"
          label="Remove its worktree once merged"
          description="Closing a session deletes its worktree when nothing in it would be lost."
        />
        <DeleteOldClosedRow key={hostId ?? "none"} hostId={hostId} />
      </SettingsSection>

      <SettingsSection title="Usage limits" footnote="You always pick the agent and model. Suggestions only offer a switch.">
        <SwitchRow
          label="Agent suggestions"
          description="Offer another agent when this one runs low, or when switching costs little."
          checked={auto.suggestions}
          fallback={INTELLIGENCE.suggestions}
          onChange={(suggestions) => saveAuto({ suggestions })}
        />
        {auto.suggestions ? (
          <SettingRow
            label={`Running low below ${auto.reserve}%`}
            description="Suggest an agent with more room below this share."
            onReset={auto.reserve !== INTELLIGENCE.reserve ? () => saveAuto({ reserve: INTELLIGENCE.reserve }) : undefined}
            resetLabel="Revert running low threshold to default"
          >
            <div className="w-full pt-2">
              <Slider
                aria-label="Running low threshold"
                min={5}
                max={50}
                step={5}
                value={[auto.reserve]}
                onValueChange={([reserve]) => {
                  if (reserve !== undefined) saveAuto({ reserve });
                }}
              />
            </div>
          </SettingRow>
        ) : null}
        <SelectRow
          label="When a usage limit runs out"
          description={LIMITS[limit.kind]?.hint}
          value={limit.kind}
          fallback="pause"
          choices={(Object.keys(LIMITS) as LimitKind[]).map((value) => ({ value, label: LIMITS[value].label }))}
          onPick={pickLimit}
        />
        {limit.kind === "handoff" ? (
          <SelectRow
            label="Hand off to"
            description="This agent takes the turn over, with its default model."
            value={limit.harness}
            choices={infos.map((candidate) => ({ value: candidate.harness, label: harnessLabel(candidate.harness) }))}
            onPick={(harness) => writeSetting("limit_policy", { kind: "handoff", harness, model: null })}
          />
        ) : null}
        <FlagRow
          settings={settings}
          path="notify_model_on_limit"
          label="Notify agents on usage pace and limits"
          description="The agent hears when it spends too fast, and once more at 90%, so it can wrap up."
        />
      </SettingsSection>

      <SettingsSection title="Offline conversations" footnote="Recent conversations from your other computers, kept here to read offline.">
        <SettingRow label="Storage on this device" control={
          <SettingNumber label="Offline conversation storage" value={budget} min={8} max={512} suffix="MB"
            onCommit={(value) => { setCacheBudget(value); setBudget(value); }} />
        } />
      </SettingsSection>

      <SettingsSection title="Background models">
        <ModelRow
          label="Titles and commit messages"
          name="Text generation model"
          {...generation}
          resetLabel="Revert text generation model to default"
        />
        <ModelRow label="Architecture" name="Architecture model" {...architecture} resetLabel="Clear the architecture model" />
      </SettingsSection>
    </div>
  );
}
