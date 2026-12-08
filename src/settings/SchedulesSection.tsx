import { useQuery } from "@tanstack/react-query";
import { Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { useNow } from "@/context/useNow";
import { api } from "@/runtime/api";
import { useAppStore } from "@/runtime/store";
import { Button } from "@/ui/button";
import { Input } from "@/ui/input";
import { Switch } from "@/ui/switch";
import { Textarea } from "@/ui/textarea";

import { SettingRow, SettingSelect, SettingsSection } from "./rows";
import { REPEATS, draftProblem, everyMins, fromLocalInput, repeatLabel, toLocalInput, type Repeat } from "./schedule.logic";

/** Settings → Schedules: prompts the host starts a session with at a set time, once or on a repeat. */
export function SchedulesSection() {
  const list = useQuery({ queryKey: ["scheduled"], queryFn: () => api.scheduled() });
  const projects = useAppStore((state) => state.projects);
  const [cwd, setCwd] = useState("");
  const [prompt, setPrompt] = useState("");
  const [when, setWhen] = useState(() => toLocalInput(Date.now() + 60 * 60 * 1000));
  const [repeat, setRepeat] = useState<Repeat>("once");
  const [saving, setSaving] = useState(false);
  const now = useNow(15_000);

  const folder = cwd === "" ? (projects[0]?.path ?? "") : cwd;
  const nextAt = fromLocalInput(when);
  const problem = draftProblem({ cwd: folder, prompt, nextAt }, now);
  const projectName = (path: string) => projects.find((project) => project.path === path)?.name ?? path;

  const save = () => {
    if (problem !== null || nextAt === null) return;
    setSaving(true);
    api
      .saveScheduled({
        id: "",
        threadId: null,
        cwd: folder,
        prompt: prompt.trim(),
        everyMins: everyMins(repeat),
        nextAt,
        lastFiredAt: null,
        paused: false,
      })
      .then(() => {
        setPrompt("");
        void list.refetch();
      })
      .catch((error: unknown) => toast.error("Could not save the schedule", { description: String(error) }))
      .finally(() => setSaving(false));
  };

  const setPaused = (id: string, paused: boolean) => {
    const entry = list.data?.find((item) => item.id === id);
    if (entry === undefined) return;
    api
      .saveScheduled({ ...entry, paused })
      .then(() => void list.refetch())
      .catch((error: unknown) => toast.error("Could not change the schedule", { description: String(error) }));
  };

  const remove = (id: string) => {
    api
      .deleteScheduled(id)
      .then(() => void list.refetch())
      .catch((error: unknown) => toast.error("Could not delete the schedule", { description: String(error) }));
  };

  return (
    <div>
      <SettingsSection title="Scheduled prompts" footnote="A due prompt starts a new session in its project.">
        {list.isPending ? (
          <SettingRow label="Loading…" />
        ) : (list.data ?? []).length === 0 ? (
          <SettingRow label="Nothing scheduled" description="Add one below." />
        ) : (
          (list.data ?? []).map((entry) => (
            <SettingRow
              key={entry.id}
              label={<span className="line-clamp-2">{entry.prompt}</span>}
              description={`${projectName(entry.cwd)} · ${repeatLabel(entry)} · next ${new Date(entry.nextAt).toLocaleString()}`}
              control={
                <>
                  <Switch
                    checked={!entry.paused}
                    onCheckedChange={(on) => setPaused(entry.id, !on)}
                    aria-label={entry.paused ? "Resume this schedule" : "Pause this schedule"}
                  />
                  <Button size="icon-sm" variant="ghost" aria-label="Delete this schedule" onClick={() => remove(entry.id)}>
                    <Trash2 />
                  </Button>
                </>
              }
            />
          ))
        )}
      </SettingsSection>

      <SettingsSection title="New schedule">
        <SettingRow
          label="Project"
          control={
            <SettingSelect
              label="Project"
              value={folder}
              choices={projects.map((project) => ({ value: project.path, label: project.name }))}
              onPick={setCwd}
              disabled={projects.length === 0}
            />
          }
        />
        <SettingRow label="Prompt">
          <Textarea
            value={prompt}
            onChange={(event) => setPrompt(event.target.value)}
            placeholder="Check CI and fix anything that broke overnight."
            aria-label="Prompt to send"
            className="mt-2 min-h-16"
          />
        </SettingRow>
        <SettingRow
          label="First run"
          control={
            <Input
              type="datetime-local"
              value={when}
              onChange={(event) => setWhen(event.target.value)}
              aria-label="First run"
              className="h-8 w-52"
            />
          }
        />
        <SettingRow
          label="Repeat"
          control={
            <SettingSelect label="Repeat" value={repeat} choices={REPEATS} onPick={(value) => setRepeat(value as Repeat)} />
          }
        />
        <SettingRow
          label={problem ?? "Ready to schedule"}
          control={
            <Button size="sm" disabled={problem !== null || saving} onClick={save}>
              <Plus />
              Schedule
            </Button>
          }
        />
      </SettingsSection>
    </div>
  );
}
