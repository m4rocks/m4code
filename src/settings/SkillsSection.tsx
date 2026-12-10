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

import { SettingRow, SettingSelect, SettingsSection } from "./rows";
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

/**
 * Settings → Skills: browse and install `SKILL.md` packages from `skills.sh` or GitHub `owner/repo`, toggle them
 * globally or per project, update or remove them, and inspect repository-shipped skills.
 */
export function SkillsSection() {
  const projects = useAppStore((state) => state.projects);
  const queryClient = useQueryClient();

  const [tab, setTab] = useState<SkillsTab>("installed");
  const [scope, setScope] = useState<string>(GLOBAL_SCOPE);
  const [filterText, setFilterText] = useState("");
  const [searchDraft, setSearchDraft] = useState("");
  const [searchQuery, setSearchQuery] = useState<string | null>(null);
  /** Keys currently in flight (`source/skillId`, `repo:<source>`, `update:<name>`, `remove:<name>`). */
  const [busyKeys, setBusyKeys] = useState<Set<string>>(() => new Set());

  const projectId =
    scope !== GLOBAL_SCOPE && projects.some((project) => project.id === scope) ? scope : undefined;
  const effectiveScope = projectId ?? GLOBAL_SCOPE;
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
    if (previous !== undefined) {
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
      .catch((error: unknown) => {
        if (previous !== undefined) queryClient.setQueryData(queryKey, previous);
        toast.error(`Could not turn ${skill.name} ${enabled ? "on" : "off"}`, { description: messageOf(error) });
      });
  };

  const handleInstall = (entry: SkillCatalogEntry) => {
    const status = catalogStatus(installed, entry);
    if (status.kind === "installed") return;
    if (status.kind === "nameInUse") {
      toast.error(`A skill with this name is already installed from ${status.source}.`);
      return;
    }
    const key = catalogEntryKey(entry);
    void withBusy([key], async () => {
      try {
        const added = await api.installSkill(entry, projectId);
        await invalidateSkills();
        toast.success(`Installed skill “${added.name}”.`);
      } catch (error) {
        toast.error("Couldn't install skill", { description: messageOf(error) });
      }
    });
  };

  const handleInstallRepo = (source: string) => {
    void withBusy([`repo:${source}`], async () => {
      try {
        const added = await api.installSkillRepo(source, projectId);
        await invalidateSkills();
        const noun = added.length === 1 ? "skill" : "skills";
        toast.success(`Installed ${added.length} ${noun} from ${source}.`);
      } catch (error) {
        toast.error(`Couldn't install ${source}`, { description: messageOf(error) });
      }
    });
  };

  const handleUpdate = (names: string[]) => {
    if (names.length === 0) return;
    void withBusy(
      names.map((name) => `update:${name}`),
      async () => {
        try {
          const result = await api.updateSkills(names);
          if (result.updated > 0) await invalidateSkills();
          if (result.failures.length === 0) {
            const noun = result.updated === 1 ? "skill" : "skills";
            toast.success(`Updated ${result.updated} ${noun}.`);
          } else if (result.updated === 0) {
            toast.error("Couldn't update skills", { description: result.failures[0] });
          } else {
            toast.warning(`Updated ${result.updated}, failed ${result.failures.length}`, {
              description: result.failures[0],
            });
          }
        } catch (error) {
          toast.error("Couldn't update skills", { description: messageOf(error) });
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
      } catch (error) {
        toast.error(`Couldn't remove ${name}`, { description: messageOf(error) });
      }
    });
  };

  const submitSearch = () => {
    const trimmed = searchDraft.trim();
    setTab("browse");
    setSearchQuery(trimmed === "" ? null : trimmed);
  };

  const resetToPopular = () => {
    setSearchDraft("");
    setSearchQuery(null);
    if (catalogQuery.isError) void catalogQuery.refetch();
  };

  const scopeChoices = [
    { value: GLOBAL_SCOPE, label: "Global (all workspaces)" },
    ...projects.map((project) => ({ value: project.id, label: `Project · ${project.name}` })),
  ];

  return (
    <div className="flex flex-col">
      <div className="flex flex-wrap items-end justify-between gap-2 border-b border-border px-3.5">
        <div role="tablist" aria-label="Skills view" className="flex items-center gap-4">
          <TabButton
            active={tab === "installed"}
            label={`Installed (${installed.length})`}
            onClick={() => setTab("installed")}
          />
          <TabButton active={tab === "browse"} label="Browse" onClick={() => setTab("browse")} />
        </div>
        <span className="pb-2 text-[12.5px] text-subtle-foreground">Syncs to all harnesses</span>
      </div>

      <SettingsSection title="Scope">
        <SettingRow
          label={tab === "installed" ? "Manage enablement for" : "Enable newly installed skills for"}
          control={
            <SettingSelect
              label="Skill scope"
              value={effectiveScope}
              choices={scopeChoices}
              onPick={setScope}
              className="min-w-48"
            />
          }
        />
      </SettingsSection>

      {tab === "installed" ? (
        <InstalledTab
          installed={installed}
          loading={installedQuery.isPending}
          error={installedQuery.isError ? installedQuery.error : null}
          projectId={projectId}
          repoSkills={repoQuery.data}
          repoLoading={repoQuery.isPending}
          filterText={filterText}
          onFilterChange={setFilterText}
          busyKeys={busyKeys}
          anyBusy={anyBusy}
          onBrowse={() => setTab("browse")}
          onToggle={handleToggle}
          onUpdate={handleUpdate}
          onUninstall={handleUninstall}
        />
      ) : (
        <BrowseTab
          installed={installed}
          searchDraft={searchDraft}
          searchQuery={searchQuery}
          entries={catalogQuery.data ?? []}
          loading={catalogQuery.isPending}
          error={catalogQuery.isError ? catalogQuery.error : null}
          busyKeys={busyKeys}
          anyBusy={anyBusy}
          onSearchDraftChange={setSearchDraft}
          onSearchSubmit={submitSearch}
          onResetPopular={resetToPopular}
          onInstall={handleInstall}
          onInstallRepo={handleInstallRepo}
        />
      )}
    </div>
  );
}

function TabButton({ active, label, onClick }: { active: boolean; label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      onClick={onClick}
      className={cn(
        "-mb-px flex h-8 items-center border-b-2 text-[13.5px] font-medium transition-colors",
        active ? "border-primary text-foreground" : "border-transparent text-muted-foreground hover:text-foreground",
      )}
    >
      {label}
    </button>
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
  const updating = names.some((name) => busyKeys.has(`update:${name}`));
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      disabled={anyBusy}
      onClick={() => onUpdate(names)}
      className="h-6 gap-1.5 px-2 text-[12.5px]"
    >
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

function InstalledTab({
  installed,
  loading,
  error,
  projectId,
  repoSkills,
  repoLoading,
  filterText,
  onFilterChange,
  busyKeys,
  anyBusy,
  onBrowse,
  onToggle,
  onUpdate,
  onUninstall,
}: {
  installed: SkillInfo[];
  loading: boolean;
  error: unknown;
  projectId: string | undefined;
  repoSkills: { name: string; description: string; folder: string }[] | undefined;
  repoLoading: boolean;
  filterText: string;
  onFilterChange: (text: string) => void;
  busyKeys: Set<string>;
  anyBusy: boolean;
  onBrowse: () => void;
  onToggle: (skill: SkillInfo, enabled: boolean) => void;
  onUpdate: (names: string[]) => void;
  onUninstall: (name: string) => void;
}) {
  const filtered = filterInstalled(installed, filterText);
  const groups = groupBySource(filtered);
  const allNames = installed.map((skill) => skill.name);

  return (
    <>
      {loading ? (
        <SettingsSection title="Installed skills">
          <SettingRow
            label={
              <span className="inline-flex items-center gap-2 text-muted-foreground">
                <Spinner className="size-[15px]" />
                Loading skills…
              </span>
            }
          />
        </SettingsSection>
      ) : error !== null ? (
        <SettingsSection title="Installed skills">
          <SettingRow label="Cannot list the skills" description={messageOf(error)} />
        </SettingsSection>
      ) : installed.length === 0 ? (
        <SettingsSection title="Installed skills">
          <div className="flex flex-col items-center gap-2.5 px-3.5 py-6 text-center">
            <p className="text-[13.5px] text-subtle-foreground">No skills installed yet.</p>
            <Button type="button" size="sm" onClick={onBrowse} className="h-7 px-3 text-[13px]">
              Browse skills.sh
            </Button>
          </div>
        </SettingsSection>
      ) : (
        <>
          <div className="mt-4 flex items-center gap-2 px-3.5">
            <div className="relative min-w-0 flex-1">
              <Search
                aria-hidden
                className="pointer-events-none absolute top-1/2 left-2.5 size-[15px] -translate-y-1/2 text-muted-foreground"
              />
              <Input
                aria-label="Filter installed skills"
                placeholder="Filter installed skills…"
                value={filterText}
                onChange={(event) => onFilterChange(event.target.value)}
                className="h-7 pl-8 text-[13.5px]"
              />
            </div>
            <UpdateButton label="Update all" names={allNames} busyKeys={busyKeys} anyBusy={anyBusy} onUpdate={onUpdate} />
          </div>

          {groups.length === 0 ? (
            <div className="px-3.5 py-6 text-center text-[13.5px] text-subtle-foreground">
              No installed skills match your filter.
            </div>
          ) : (
            groups.map((group) => {
              const groupNames = group.skills.map((skill) => skill.name);
              return (
                <SettingsSection
                  key={group.source}
                  title={group.source}
                  action={
                    <UpdateButton
                      label="Update repo"
                      names={groupNames}
                      busyKeys={busyKeys}
                      anyBusy={anyBusy}
                      onUpdate={onUpdate}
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
                    const removing = busyKeys.has(`remove:${skill.name}`);
                    return (
                      <SettingRow
                        key={skill.name}
                        label={skill.name}
                        description={description}
                        control={
                          <>
                            <Switch
                              checked={skill.enabled}
                              onCheckedChange={(on) => onToggle(skill, on)}
                              aria-label={`${skill.enabled ? "Turn off" : "Turn on"} ${skill.name}`}
                            />
                            <UpdateButton
                              label="Update"
                              names={[skill.name]}
                              busyKeys={busyKeys}
                              anyBusy={anyBusy}
                              onUpdate={onUpdate}
                            />
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              disabled={anyBusy}
                              onClick={() => onUninstall(skill.name)}
                              className="h-6 px-2 text-[12.5px] text-muted-foreground hover:text-destructive"
                            >
                              {removing ? (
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
              );
            })
          )}
        </>
      )}

      {projectId !== undefined ? (
        <SettingsSection title="Repository skills">
          {repoLoading ? (
            <SettingRow
              label={
                <span className="inline-flex items-center gap-2 text-muted-foreground">
                  <Spinner className="size-[15px]" />
                  Looking for repository skills…
                </span>
              }
            />
          ) : (repoSkills ?? []).length === 0 ? (
            <SettingRow label="This repository has no skills of its own." />
          ) : (
            (repoSkills ?? []).map((skill) => (
              <SettingRow
                key={`${skill.folder}/${skill.name}`}
                label={skill.name}
                description={skill.description ? `${skill.folder} · ${skill.description}` : skill.folder}
              />
            ))
          )}
        </SettingsSection>
      ) : null}
    </>
  );
}

function BrowseTab({
  installed,
  searchDraft,
  searchQuery,
  entries,
  loading,
  error,
  busyKeys,
  anyBusy,
  onSearchDraftChange,
  onSearchSubmit,
  onResetPopular,
  onInstall,
  onInstallRepo,
}: {
  installed: SkillInfo[];
  searchDraft: string;
  searchQuery: string | null;
  entries: SkillCatalogEntry[];
  loading: boolean;
  error: unknown;
  busyKeys: Set<string>;
  anyBusy: boolean;
  onSearchDraftChange: (value: string) => void;
  onSearchSubmit: () => void;
  onResetPopular: () => void;
  onInstall: (entry: SkillCatalogEntry) => void;
  onInstallRepo: (source: string) => void;
}) {
  const shown = searchQuery === null ? entries.slice(0, POPULAR_LIMIT) : entries;
  const heading =
    searchQuery !== null ? `Results for ${searchQuery} (${shown.length})` : "Popular on skills.sh";
  const repo = repoToInstall(searchQuery, shown);
  const installingRepo = repo !== null && busyKeys.has(`repo:${repo}`);

  return (
    <>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          onSearchSubmit();
        }}
        className="mt-4 flex items-center gap-2 px-3.5"
      >
        <div className="relative min-w-0 flex-1">
          <Search
            aria-hidden
            className="pointer-events-none absolute top-1/2 left-2.5 size-[15px] -translate-y-1/2 text-muted-foreground"
          />
          <Input
            aria-label="Search skills.sh or GitHub owner/repo"
            placeholder="Search skills.sh or enter owner/repo…"
            value={searchDraft}
            onChange={(event) => onSearchDraftChange(event.target.value)}
            className="h-7 pl-8 text-[13.5px]"
          />
        </div>
        <Button type="submit" size="sm" className="h-7 px-2.5 text-[13px]">
          Search
        </Button>
        {searchQuery !== null || error !== null ? (
          <Button type="button" variant="outline" size="sm" onClick={onResetPopular} className="h-7 px-2.5 text-[13px]">
            Popular
          </Button>
        ) : null}
      </form>

      {loading ? (
        <SettingsSection
          title={
            searchQuery !== null
              ? `Searching for ${searchQuery}`
              : "Loading popular skills from skills.sh"
          }
        >
          <div className="flex items-center gap-2 px-3.5 py-4 text-[13.5px] text-muted-foreground">
            <Spinner className="size-[15px]" />
            Fetching catalog…
          </div>
        </SettingsSection>
      ) : error !== null ? (
        <SettingsSection title="Could not load skills">
          <SettingRow label="Could not load skills" description={messageOf(error)} />
        </SettingsSection>
      ) : (
        <SettingsSection
          title={heading}
          action={
            repo === null ? undefined : (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={anyBusy}
                onClick={() => onInstallRepo(repo)}
                className="h-6 gap-1.5 px-2 text-[12.5px]"
              >
                {installingRepo ? (
                  <>
                    <Spinner className="size-[13px]" />
                    Installing repository…
                  </>
                ) : (
                  "Install repository"
                )}
              </Button>
            )
          }
        >
          {shown.length === 0 ? (
            <SettingRow
              label="No skills found"
              description="Try a different search or enter a GitHub owner/repo."
            />
          ) : (
            shown.map((entry) => {
              const key = catalogEntryKey(entry);
              const status = catalogStatus(installed, entry);
              const busy = busyKeys.has(key) || busyKeys.has(`repo:${entry.source}`);
              const parts = [entry.source];
              if (entry.installs > 0) parts.push(`${formatInstalls(entry.installs)} installs`);
              if (entry.isOfficial) parts.push("Official");
              if (status.kind === "nameInUse") parts.push(`Name used by ${status.source}`);

              return (
                <SettingRow
                  key={key}
                  label={entry.name}
                  description={parts.join(" · ")}
                  control={
                    busy ? (
                      <Button type="button" variant="outline" size="sm" disabled className="h-6 gap-1.5 px-2 text-[12.5px]">
                        <Spinner className="size-[13px]" />
                        Installing…
                      </Button>
                    ) : status.kind === "installed" ? (
                      <Button type="button" variant="outline" size="sm" disabled className="h-6 px-2 text-[12.5px]">
                        Installed
                      </Button>
                    ) : status.kind === "nameInUse" ? (
                      <Button type="button" variant="outline" size="sm" disabled className="h-6 px-2 text-[12.5px]">
                        Name in use
                      </Button>
                    ) : (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={anyBusy}
                        onClick={() => onInstall(entry)}
                        className="h-6 px-2 text-[12.5px]"
                      >
                        Install
                      </Button>
                    )
                  }
                />
              );
            })
          )}
        </SettingsSection>
      )}
    </>
  );
}
