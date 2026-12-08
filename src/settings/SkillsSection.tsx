import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";

import { api } from "@/runtime/api";
import { Switch } from "@/ui/switch";

import { SettingRow, SettingsSection } from "./rows";

/** Settings → Skills: the installed skill packages, each linked into every enabled agent while it is on. */
export function SkillsSection() {
  const skills = useQuery({ queryKey: ["skills"], queryFn: () => api.skills() });

  const toggle = (name: string, enabled: boolean) => {
    api
      .toggleSkill(name, enabled)
      .then(() => void skills.refetch())
      .catch((error: unknown) => toast.error(`Could not turn ${name} ${enabled ? "on" : "off"}`, { description: String(error) }));
  };

  return (
    <div>
      <SettingsSection title="Installed skills" footnote="A skill that is on is linked into every enabled agent.">
        {skills.isPending ? (
          <SettingRow label="Loading…" />
        ) : skills.isError ? (
          <SettingRow label="Cannot list the skills" description={String(skills.error)} />
        ) : (skills.data ?? []).length === 0 ? (
          <SettingRow label="No skills installed" description="Skills installed with the previous m4code show up here." />
        ) : (
          (skills.data ?? []).map((skill) => (
            <SettingRow
              key={skill.name}
              label={skill.name}
              description={skill.description || skill.path}
              control={
                <Switch
                  checked={skill.enabled}
                  onCheckedChange={(on) => toggle(skill.name, on)}
                  aria-label={`${skill.enabled ? "Turn off" : "Turn on"} ${skill.name}`}
                />
              }
            />
          ))
        )}
      </SettingsSection>
    </div>
  );
}
