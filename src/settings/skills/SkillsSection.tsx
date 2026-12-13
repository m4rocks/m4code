import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Search } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { messageOf } from "@/lib/errors";
import { cn } from "@/lib/utils";
import type { SkillCatalogEntry } from "@/protocol/SkillCatalogEntry";
import type { SkillInfo } from "@/protocol/SkillInfo";
import { api } from "@/runtime/api";
import { useAppStore } from "@/runtime/store";
import { Button } from "@/ui/button";
import { Input } from "@/ui/input";
import { Spinner } from "@/ui/spinner";
import { Switch } from "@/ui/switch";

import { SettingRow, SettingSelect, SettingsSection } from "../rows";
import {
  catalogEntryKey,
  catalogStatus,
  filterInstalled,
  formatInstalls,
  groupBySource,
  repoToInstall,
} from "./skills.logic";

type SkillsTab = "installed" | "browse";
const GLOBAL_SCOPE = "__global__";
const POPULAR_LIMIT = 40;

function SearchInput({
  label,
  placeholder,
  value,
  onChange,
}: {
  label: string;
  placeholder: string;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <div className="relative min-w-0 flex-1">
      <Search aria-hidden className="pointer-events-none absolute top-1/2 left-2.5 size-[15px] -translate-y-1/2 text-muted-foreground" />
      <Input
        aria-label={label}
        placeholder={placeholder}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="h-7 pl-8 text-[13.5px]"
      />
    </div>
  );
}

function LoadingRow({ text }: { text: string }) {
  return (
    <SettingRow
      label={
        <span className="inline-flex items-center gap-2 text-muted-foreground">
          <Spinner className="size-[15px]" />
          {text}
        </span>
      }
    />
  );
}

function UpdateButton({
  label,
  names,
  busyKeys,
  anyBusy,
  onUpdate,
}: {
  label: string;
  names: string[];
  busyKeys: Set<string>;
  anyBusy: boolean;
  onUpdate: (names: string[]) => void;
}) {
  const updating = names.some((n) => busyKeys.has(`update:${n}`));
  return (
    <Button type="button" variant="outline" size="sm" disabled={anyBusy} onClick={() => onUpdate(names)} className="h-6 gap-1.5 px-2 text-[12.5px]">
      {updating ? (
        <>
          <Spinner className="size-[13px]" />
          Updating…
        </>
      ) : (
        label
      )}
    </Button>
  );
}

export function SkillsSection() {
  const projects = useAppStore((s) => s.projects);
  const queryClient = useQueryClient();

  const [tab, setTab] = useState<SkillsTab>("installed");
  const [scope, setScope] = useState(GLOBAL_SCOPE);
  const [filterText, setFilterText] = useState("");
  const [searchDraft, setSearchDraft] = useState("");
  const [searchQuery, setSearchQuery] = useState<string | null>(null);
  const [busyKeys, setBusyKeys] = useState<Set<string>>(() => new Set());

  const projectId = scope !== GLOBAL_SCOPE && projects.some((p) => p.id === scope) ? scope : undefined;
  const anyBusy = busyKeys.size > 0;

  const installedQuery = useQuery({
    queryKey: ["skills", "list", projectId ?? "global"],
    queryFn: () => api.skills(projectId),
  });
  const repoQuery = useQuery({
    queryKey: ["skills", "repo", projectId],
    queryFn: () => api.repoSkills(projectId!),
    enabled: tab === "installed" && projectId !== undefined,
  });
  const catalogQuery = useQuery({
    queryKey: ["skills", "catalog", searchQuery ?? ""],
    queryFn: () => api.skillsCatalog(searchQuery ?? undefined),
    enabled: tab === "browse",
    staleTime: 60_000,
    retry: false,
  });

  const installed = installedQuery.data ?? [];
  const invalidateSkills = () => queryClient.invalidateQueries({ queryKey: ["skills", "list"] });

  const withBusy = async <T,>(keys: string[], work: () => Promise<T>): Promise<T | undefined> => {
    if (busyKeys.size > 0) {
      toast.info("Wait for the current skill operation to finish.");
      return undefined;
    }
    setBusyKeys(new Set(keys));
    try {
      return await work();
    } finally {
      setBusyKeys(new Set());
    }
  };

  const handleToggle = (skill: SkillInfo, enabled: boolean) => {
    const queryKey = ["skills", "list", projectId ?? "global"];
    const previous = queryClient.getQueryData<SkillInfo[]>(queryKey);
    if (previous) {
      queryClient.setQueryData<SkillInfo[]>(
        queryKey,
        previous.map((item) =>
          item.name === skill.name
            ? { ...item, enabled, ...(projectId === undefined ? { globalEnabled: enabled } : {}) }
            : item,
        ),
      );
    }
    api
      .toggleSkill(skill.name, enabled, projectId)
      .then(() => void invalidateSkills())
      .catch((err: unknown) => {
        if (previous) queryClient.setQueryData(queryKey, previous);
        toast.error(`Could not turn ${skill.name} ${enabled ? "on" : "off"}`, { description: messageOf(err) });
      });
  };

  const handleInstall = (entry: SkillCatalogEntry) => {
    const status = catalogStatus(installed, entry);
    if (status.kind === "installed") return;
    if (status.kind === "nameInUse") return void toast.error(`A skill with this name is already installed from ${status.source}.`);
    void withBusy([catalogEntryKey(entry)], async () => {
      try {
        const added = await api.installSkill(entry, projectId);
        await invalidateSkills();
        toast.success(`Installed skill “${added.name}”.`);
      } catch (err) {
        toast.error("Couldn't install skill", { description: messageOf(err) });
      }
    });
  };

  const handleInstallRepo = (source: string) => {
    void withBusy([`repo:${source}`], async () => {
      try {
        const added = await api.installSkillRepo(source, projectId);
        await invalidateSkills();
        toast.success(`Installed ${added.length} ${added.length === 1 ? "skill" : "skills"} from ${source}.`);
      } catch (err) {
        toast.error(`Couldn't install ${source}`, { description: messageOf(err) });
      }
    });
  };

  const handleUpdate = (names: string[]) => {
    if (names.length === 0) return;
    void withBusy(
      names.map((n) => `update:${n}`),
      async () => {
        try {
          const res = await api.updateSkills(names);
          if (res.updated > 0) await invalidateSkills();
          if (res.failures.length === 0) {
            toast.success(`Updated ${res.updated} ${res.updated === 1 ? "skill" : "skills"}.`);
          } else if (res.updated === 0) {
            toast.error("Couldn't update skills", { description: res.failures[0] });
          } else {
            toast.warning(`Updated ${res.updated}, failed ${res.failures.length}`, { description: res.failures[0] });
          }
        } catch (err) {
          toast.error("Couldn't update skills", { description: messageOf(err) });
        }
      },
    );
  };

  const handleUninstall = (name: string) => {
    void withBusy([`remove:${name}`], async () => {
      try {
        await api.uninstallSkill(name);
        await invalidateSkills();
        toast.success(`Removed skill “${name}”.`);
      } catch (err) {
        toast.error(`Couldn't remove ${name}`, { description: messageOf(err) });
      }
    });
  };

  const scopeChoices = [
    { value: GLOBAL_SCOPE, label: "Global (all workspaces)" },
    ...projects.map((p) => ({ value: p.id, label: `Project · ${p.name}` })),
  ];

  const groups = groupBySource(filterInstalled(installed, filterText));
  const catalogEntries = catalogQuery.data ?? [];
  const shownCatalog = searchQuery === null ? catalogEntries.slice(0, POPULAR_LIMIT) : catalogEntries;
  const repo = repoToInstall(searchQuery, shownCatalog);

  return (
    <div className="flex flex-col">
      <div className="flex flex-wrap items-end justify-between gap-2 border-b border-border px-4 md:px-6">
        <div role="tablist" aria-label="Skills view" className="flex items-center gap-4">
          {(
            [
              ["installed", `Installed (${installed.length})`],
              ["browse", "Browse"],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={tab === id}
              onClick={() => setTab(id)}
              className={cn(
                "-mb-px flex h-8 items-center border-b-2 text-[13.5px] font-medium transition-colors",
                tab === id ? "border-primary text-foreground" : "border-transparent text-muted-foreground hover:text-foreground",
              )}
            >
              {label}
            </button>
          ))}
        </div>
        <span className="pb-2 text-[12.5px] text-subtle-foreground">Syncs to all harnesses</span>
      </div>

      <SettingsSection title="Scope">
        <SettingRow
          label={tab === "installed" ? "Manage enablement for" : "Enable newly installed skills for"}
          control={
            <SettingSelect
              label="Skill scope"
              value={projectId ?? GLOBAL_SCOPE}
              choices={scopeChoices}
              onPick={setScope}
              className="min-w-48"
            />
          }
        />
      </SettingsSection>

      {tab === "installed" ? (
        <>
          {installedQuery.isPending ? (
            <SettingsSection title="Installed skills">
              <LoadingRow text="Loading skills…" />
            </SettingsSection>
          ) : installedQuery.isError ? (
            <SettingsSection title="Installed skills">
              <SettingRow label="Cannot list the skills" description={messageOf(installedQuery.error)} />
            </SettingsSection>
          ) : installed.length === 0 ? (
            <SettingsSection title="Installed skills">
              <div className="flex flex-col items-center gap-2.5 px-6 py-6 text-center">
                <p className="text-[13.5px] text-subtle-foreground">No skills installed yet.</p>
                <Button type="button" size="sm" onClick={() => setTab("browse")} className="h-7 px-3 text-[13px]">
                  Browse skills.sh
                </Button>
              </div>
            </SettingsSection>
          ) : (
            <>
              <div className="mt-4 flex flex-wrap items-center gap-2 px-4 md:px-6">
                <SearchInput
                  label="Filter installed skills"
                  placeholder="Filter installed skills…"
                  value={filterText}
                  onChange={setFilterText}
                />
                <UpdateButton
                  label="Update all"
                  names={installed.map((s) => s.name)}
                  busyKeys={busyKeys}
                  anyBusy={anyBusy}
                  onUpdate={handleUpdate}
                />
              </div>

              {groups.length === 0 ? (
                <div className="px-6 py-6 text-center text-[13.5px] text-subtle-foreground">
                  No installed skills match your filter.
                </div>
              ) : (
                groups.map((group) => (
                  <SettingsSection
                    key={group.source}
                    title={group.source}
                    action={
                      <UpdateButton
                        label="Update repo"
                        names={group.skills.map((s) => s.name)}
                        busyKeys={busyKeys}
                        anyBusy={anyBusy}
                        onUpdate={handleUpdate}
                      />
                    }
                  >
                    {group.skills.map((skill) => {
                      const inherited = projectId !== undefined && skill.globalEnabled;
                      const description = inherited
                        ? skill.description
                          ? `Enabled globally · ${skill.description}`
                          : "Enabled globally"
                        : skill.description || skill.path;
                      return (
                        <SettingRow
                          key={skill.name}
                          label={skill.name}
                          description={description}
                          control={
                            <>
                              <Switch
                                checked={skill.enabled}
                                onCheckedChange={(on) => handleToggle(skill, on)}
                                aria-label={`${skill.enabled ? "Turn off" : "Turn on"} ${skill.name}`}
                              />
                              <UpdateButton label="Update" names={[skill.name]} busyKeys={busyKeys} anyBusy={anyBusy} onUpdate={handleUpdate} />
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                disabled={anyBusy}
                                onClick={() => handleUninstall(skill.name)}
                                className="h-6 px-2 text-[12.5px] text-muted-foreground hover:text-destructive"
                              >
                                {busyKeys.has(`remove:${skill.name}`) ? (
                                  <>
                                    <Spinner className="size-[13px]" />
                                    Removing…
                                  </>
                                ) : (
                                  "Remove"
                                )}
                              </Button>
                            </>
                          }
                        />
                      );
                    })}
                  </SettingsSection>
                ))
              )}
            </>
          )}

          {projectId !== undefined && (
            <SettingsSection title="Repository skills">
              {repoQuery.isPending ? (
                <LoadingRow text="Looking for repository skills…" />
              ) : (repoQuery.data ?? []).length === 0 ? (
                <SettingRow label="This repository has no skills of its own." />
              ) : (
                (repoQuery.data ?? []).map((skill) => (
                  <SettingRow
                    key={`${skill.folder}/${skill.name}`}
                    label={skill.name}
                    description={skill.description ? `${skill.folder} · ${skill.description}` : skill.folder}
                  />
                ))
              )}
            </SettingsSection>
          )}
        </>
      ) : (
        <>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const trimmed = searchDraft.trim();
              setTab("browse");
              setSearchQuery(trimmed === "" ? null : trimmed);
            }}
            className="mt-4 flex flex-wrap items-center gap-2 px-4 md:px-6"
          >
            <SearchInput
              label="Search skills.sh or GitHub owner/repo"
              placeholder="Search skills.sh or enter owner/repo…"
              value={searchDraft}
              onChange={setSearchDraft}
            />
            <Button type="submit" size="sm" className="h-7 px-2.5 text-[13px]">Search</Button>
            {(searchQuery !== null || catalogQuery.isError) && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  setSearchDraft("");
                  setSearchQuery(null);
                  if (catalogQuery.isError) void catalogQuery.refetch();
                }}
                className="h-7 px-2.5 text-[13px]"
              >
                Popular
              </Button>
            )}
          </form>

          {catalogQuery.isPending ? (
            <SettingsSection title={searchQuery !== null ? `Searching for ${searchQuery}` : "Loading popular skills from skills.sh"}>
              <div className="flex items-center gap-2 px-6 py-4 text-[13.5px] text-muted-foreground">
                <Spinner className="size-[15px]" />
                Fetching catalog…
              </div>
            </SettingsSection>
          ) : catalogQuery.isError ? (
            <SettingsSection title="Could not load skills">
              <SettingRow label="Could not load skills" description={messageOf(catalogQuery.error)} />
            </SettingsSection>
          ) : (
            <SettingsSection
              title={searchQuery !== null ? `Results for ${searchQuery} (${shownCatalog.length})` : "Popular on skills.sh"}
              action={
                repo !== null ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={anyBusy}
                    onClick={() => handleInstallRepo(repo)}
                    className="h-6 gap-1.5 px-2 text-[12.5px]"
                  >
                    {busyKeys.has(`repo:${repo}`) ? (
                      <>
                        <Spinner className="size-[13px]" />
                        Installing repository…
                      </>
                    ) : (
                      "Install repository"
                    )}
                  </Button>
                ) : undefined
              }
            >
              {shownCatalog.length === 0 ? (
                <SettingRow label="No skills found" description="Try a different search or enter a GitHub owner/repo." />
              ) : (
                shownCatalog.map((entry) => {
                  const key = catalogEntryKey(entry);
                  const status = catalogStatus(installed, entry);
                  const busy = busyKeys.has(key) || busyKeys.has(`repo:${entry.source}`);
                  const parts = [
                    entry.source,
                    entry.installs > 0 && `${formatInstalls(entry.installs)} installs`,
                    entry.isOfficial && "Official",
                    status.kind === "nameInUse" && `Name used by ${status.source}`,
                  ].filter(Boolean);
                  const actionable = !busy && status.kind === "available";
                  return (
                    <SettingRow
                      key={key}
                      label={entry.name}
                      description={parts.join(" · ")}
                      control={
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={!actionable || anyBusy}
                          onClick={actionable ? () => handleInstall(entry) : undefined}
                          className={cn("h-6 px-2 text-[12.5px]", busy && "gap-1.5")}
                        >
                          {busy ? (
                            <>
                              <Spinner className="size-[13px]" />
                              Installing…
                            </>
                          ) : status.kind === "installed" ? (
                            "Installed"
                          ) : status.kind === "nameInUse" ? (
                            "Name in use"
                          ) : (
                            "Install"
                          )}
                        </Button>
                      }
                    />
                  );
                })
              )}
            </SettingsSection>
          )}
        </>
      )}
    </div>
  );
}
