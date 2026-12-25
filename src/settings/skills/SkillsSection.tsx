import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, Search } from "lucide-react";
import { useState, type ComponentProps, type ReactNode } from "react";
import { toast } from "sonner";

import { ConfirmDialog } from "@/components/ConfirmDialog";
import { messageOf } from "@/lib/errors";
import { cn } from "@/lib/utils";
import type { SkillCatalogEntry } from "@/protocol/SkillCatalogEntry";
import type { SkillInfo } from "@/protocol/SkillInfo";
import { api } from "@/runtime/api";
import { useAppStore } from "@/runtime/store";
import { Button } from "@/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/ui/collapsible";
import { Input } from "@/ui/input";
import { Spinner } from "@/ui/spinner";
import { Switch } from "@/ui/switch";

import { SelectRow, SettingRow, SettingsSection } from "../rows";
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

/** A small button that shows a spinner and `working` while its own operation runs; any operation disables them all. */
function BusyButton({ busy, working, children, className, ...props }: ComponentProps<typeof Button> & { busy: boolean; working: string }) {
  return (
    <Button type="button" variant="outline" size="sm" className={cn("h-6 px-2 text-[13px]", className)} {...props}>
      {busy ? (
        <>
          <Spinner className="size-[13px]" />
          {working}
        </>
      ) : (
        children
      )}
    </Button>
  );
}

function UpdateButton({ label, names, busyKeys, onUpdate }: {
  label: string;
  names: string[];
  busyKeys: Set<string>;
  onUpdate: (names: string[]) => void;
}) {
  return (
    <BusyButton
      busy={names.some((n) => busyKeys.has(`update:${n}`))}
      working="Updating…"
      disabled={busyKeys.size > 0}
      onClick={() => onUpdate(names)}
    >
      {label}
    </BusyButton>
  );
}

function ExpandableSkillRow({
  name,
  meta,
  description,
  control,
  actions,
}: {
  name: string;
  meta?: string;
  description?: string;
  control?: ReactNode;
  actions?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const expandable = Boolean(description || actions);

  const title = (
    <>
      <span className="wrap-anywhere">{name}</span>
      {meta && <span className="text-[12.5px] text-subtle-foreground">· {meta}</span>}
    </>
  );

  if (!expandable) {
    return <SettingRow label={<span className="inline-flex flex-wrap items-center gap-x-1.5">{title}</span>} control={control} />;
  }

  const detailsLabel = meta ? `${name} (${meta})` : name;

  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <SettingRow
        label={
          <CollapsibleTrigger asChild>
            <button
              type="button"
              className="flex w-full min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
              aria-label={`${open ? "Hide" : "Show"} details for ${detailsLabel}`}
            >
              <ChevronDown
                aria-hidden
                className={cn("size-3.5 shrink-0 text-subtle-foreground transition-transform", open && "rotate-180")}
              />
              {title}
            </button>
          </CollapsibleTrigger>
        }
        control={control}
      />
      <CollapsibleContent className="overflow-hidden duration-200 data-open:animate-accordion-down data-closed:animate-accordion-up">
        <div className="pr-4 pb-3.5 pl-9 md:pb-3">
          {description && (
            <p className="text-[13px] leading-relaxed wrap-anywhere text-subtle-foreground">{description}</p>
          )}
          {actions && (
            <div className={cn("flex flex-wrap items-center gap-2", description && "mt-2.5")}>{actions}</div>
          )}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

function SkillRow({
  skill,
  projectId,
  busyKeys,
  onToggle,
  onUpdate,
  onUninstall,
}: {
  skill: SkillInfo;
  projectId: string | undefined;
  busyKeys: Set<string>;
  onToggle: (skill: SkillInfo, enabled: boolean) => void;
  onUpdate: (names: string[]) => void;
  onUninstall: (name: string) => void;
}) {
  return (
    <ExpandableSkillRow
      name={skill.name}
      meta={projectId !== undefined && skill.globalEnabled ? "Enabled globally" : undefined}
      description={skill.description || skill.path}
      control={
        <Switch
          checked={skill.enabled}
          onCheckedChange={(on) => onToggle(skill, on)}
          aria-label={`${skill.enabled ? "Turn off" : "Turn on"} ${skill.name}`}
        />
      }
      actions={
        <>
          <UpdateButton label="Update" names={[skill.name]} busyKeys={busyKeys} onUpdate={onUpdate} />
          <BusyButton
            variant="ghost"
            busy={busyKeys.has(`remove:${skill.name}`)}
            working="Removing…"
            disabled={busyKeys.size > 0}
            onClick={() => onUninstall(skill.name)}
            className="text-muted-foreground hover:text-destructive"
          >
            Remove
          </BusyButton>
        </>
      }
    />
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
  const [removingSkill, setRemovingSkill] = useState<string | null>(null);
  const [busyKeys, setBusyKeys] = useState<Set<string>>(() => new Set());

  const projectId = scope !== GLOBAL_SCOPE && projects.some((p) => p.id === scope) ? scope : undefined;
  const anyBusy = busyKeys.size > 0;

  const listKey = ["skills", "list", projectId ?? "global"];
  const installedQuery = useQuery({
    queryKey: listKey,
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

  /** Runs one operation at a time, under the `keys` whose buttons show it. */
  const withBusy = async (keys: string[], failure: string, work: () => Promise<unknown>) => {
    if (anyBusy) return void toast.info("Wait for the current skill operation to finish.");
    setBusyKeys(new Set(keys));
    try {
      await work();
    } catch (err) {
      toast.error(failure, { description: messageOf(err) });
    } finally {
      setBusyKeys(new Set());
    }
  };

  const handleToggle = (skill: SkillInfo, enabled: boolean) => {
    const previous = queryClient.getQueryData<SkillInfo[]>(listKey);
    if (previous) {
      queryClient.setQueryData<SkillInfo[]>(
        listKey,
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
        if (previous) queryClient.setQueryData(listKey, previous);
        toast.error(`Could not turn ${skill.name} ${enabled ? "on" : "off"}`, { description: messageOf(err) });
      });
  };

  const handleInstall = (entry: SkillCatalogEntry) => {
    void withBusy([catalogEntryKey(entry)], "Couldn't install skill", async () => {
      const added = await api.installSkill(entry, projectId);
      await invalidateSkills();
      toast.success(`Installed skill “${added.name}”.`);
    });
  };

  const handleInstallRepo = (source: string) =>
    void withBusy([`repo:${source}`], `Couldn't install ${source}`, async () => {
      const added = await api.installSkillRepo(source, projectId);
      await invalidateSkills();
      toast.success(`Installed ${added.length} ${added.length === 1 ? "skill" : "skills"} from ${source}.`);
    });

  const handleUpdate = (names: string[]) =>
    void withBusy(names.map((n) => `update:${n}`), "Couldn't update skills", async () => {
      const { updated, failures } = await api.updateSkills(names);
      if (updated > 0) await invalidateSkills();
      if (failures.length === 0) toast.success(`Updated ${updated} ${updated === 1 ? "skill" : "skills"}.`);
      else if (updated === 0) toast.error("Couldn't update skills", { description: failures[0] });
      else toast.warning(`Updated ${updated}, failed ${failures.length}`, { description: failures[0] });
    });

  const handleUninstall = (name: string) =>
    void withBusy([`remove:${name}`], `Couldn't remove ${name}`, async () => {
      await api.uninstallSkill(name);
      await invalidateSkills();
      toast.success(`Removed skill “${name}”.`);
    });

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
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 pb-2 md:px-6">
        <div role="tablist" aria-label="Skills view" className="inline-flex items-center gap-1 rounded-lg bg-card p-1">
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
                "flex h-7 items-center rounded-md px-2.5 text-[13px] font-medium transition-colors",
                tab === id ? "bg-background text-foreground" : "text-muted-foreground hover:text-foreground",
              )}
            >
              {label}
            </button>
          ))}
        </div>
        <span className="text-[13px] text-subtle-foreground">Shared with every agent</span>
      </div>

      <SettingsSection title="Scope">
        <SelectRow
          label={tab === "installed" ? "Turn skills on or off for" : "Turn new skills on for"}
          name="Skill scope"
          value={projectId ?? GLOBAL_SCOPE}
          choices={scopeChoices}
          onPick={setScope}
          className="min-w-48"
        />
      </SettingsSection>

      {tab === "installed" ? (
        <>
          {installedQuery.isError || installed.length === 0 ? (
            <SettingsSection title="Installed skills">
              {installedQuery.isPending ? (
                <LoadingRow text="Loading skills…" />
              ) : installedQuery.isError ? (
                <SettingRow label="Cannot list the skills" description={messageOf(installedQuery.error)} />
              ) : (
                <div className="flex flex-col items-center gap-2.5 px-6 py-6 text-center">
                  <p className="text-[13.5px] text-subtle-foreground">No skills installed yet.</p>
                  <Button type="button" size="sm" onClick={() => setTab("browse")} className="h-7 px-3 text-[13px]">
                    Browse skills.sh
                  </Button>
                </div>
              )}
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
                              onUpdate={handleUpdate}
                      />
                    }
                  >
                    {group.skills.map((skill) => (
                      <SkillRow
                        key={skill.name}
                        skill={skill}
                        projectId={projectId}
                        busyKeys={busyKeys}
                              onToggle={handleToggle}
                        onUpdate={handleUpdate}
                        onUninstall={(name) => setRemovingSkill(name)}
                      />
                    ))}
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
                  <ExpandableSkillRow
                    key={`${skill.folder}/${skill.name}`}
                    name={skill.name}
                    meta={skill.folder}
                    description={skill.description || undefined}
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
              setSearchQuery(searchDraft.trim() || null);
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
                  <BusyButton
                    busy={busyKeys.has(`repo:${repo}`)}
                    working="Installing repository…"
                    disabled={anyBusy}
                    onClick={() => handleInstallRepo(repo)}
                  >
                    Install repository
                  </BusyButton>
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
                  return (
                    <SettingRow
                      key={key}
                      label={entry.name}
                      description={parts.join(" · ")}
                      control={
                        <BusyButton
                          busy={busy}
                          working="Installing…"
                          disabled={anyBusy || status.kind !== "available"}
                          onClick={() => handleInstall(entry)}
                        >
                          {status.kind === "installed" ? "Installed" : status.kind === "nameInUse" ? "Name in use" : "Install"}
                        </BusyButton>
                      }
                    />
                  );
                })
              )}
            </SettingsSection>
          )}
        </>
      )}
      {removingSkill && (
        <ConfirmDialog
          size="sm"
          title={`Remove ${removingSkill}?`}
          action="Remove"
          variant="destructive"
          onConfirm={() => {
            const target = removingSkill;
            setRemovingSkill(null);
            handleUninstall(target);
          }}
          onCancel={() => setRemovingSkill(null)}
        >
          This uninstalls the skill and removes its symlinks across your enabled agents.
        </ConfirmDialog>
      )}
    </div>
  );
}
