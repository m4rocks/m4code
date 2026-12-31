import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, Search } from "lucide-react";
import { useMemo, useState, type ComponentProps, type ReactNode } from "react";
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
import { Segmented } from "@/ui/segmented";
import { Spinner } from "@/ui/spinner";
import { Switch } from "@/ui/switch";

import { SelectRow, SettingRow, SettingsSection, SettingsToolbar } from "../rows";
import {
  catalogEntryKey,
  filterInstalled,
  formatInstalls,
  groupBySource,
  repoToInstall,
} from "./skills.logic";

type SkillsTab = "installed" | "browse";
const GLOBAL_SCOPE = "__global__";
const POPULAR_LIMIT = 40;
const EMPTY_INSTALLED: SkillInfo[] = [];
const EMPTY_CATALOG: SkillCatalogEntry[] = [];

/** Mirrors `folderName`/`validSkillName` in `skills.logic`, so catalog status can read from precomputed lookups. */
function validSkillName(name: string): boolean {
  return name.length <= 128 && !name.includes("..") && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name);
}

function catalogFolder(entry: Pick<SkillCatalogEntry, "name" | "skillId">): string | null {
  if (validSkillName(entry.name)) return entry.name;
  if (validSkillName(entry.skillId)) return entry.skillId;
  return null;
}

interface InstalledLookup {
  bySourceSkill: Set<string>;
  byName: Map<string, SkillInfo>;
}

function buildInstalledLookup(installed: readonly SkillInfo[]): InstalledLookup {
  const bySourceSkill = new Set<string>();
  const byName = new Map<string, SkillInfo>();
  for (const skill of installed) {
    bySourceSkill.add(`${skill.source.toLowerCase()}\n${skill.skillId}`);
    const name = skill.name.toLowerCase();
    if (!byName.has(name)) byName.set(name, skill);
  }
  return { bySourceSkill, byName };
}

function lookupCatalogStatus(
  lookup: InstalledLookup,
  entry: SkillCatalogEntry,
): { kind: "available" } | { kind: "installed" } | { kind: "nameInUse"; source: string } {
  if (lookup.bySourceSkill.has(`${entry.source.toLowerCase()}\n${entry.skillId}`)) return { kind: "installed" };
  const folder = catalogFolder(entry);
  if (folder !== null) {
    const conflict = lookup.byName.get(folder.toLowerCase());
    if (conflict !== undefined) return { kind: "nameInUse", source: conflict.source };
  }
  return { kind: "available" };
}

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
      <Search aria-hidden className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
      <Input
        aria-label={label}
        placeholder={placeholder}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="h-8 pl-8"
      />
    </div>
  );
}

function LoadingRow({ text }: { text: string }) {
  return (
    <SettingRow
      label={
        <span className="inline-flex items-center gap-2 text-muted-foreground">
          <Spinner className="size-4" />
          {text}
        </span>
      }
    />
  );
}

/** A small button that shows a spinner and `working` while its own operation runs; any operation disables them all. */
function BusyButton({ busy, working, children, className, ...props }: ComponentProps<typeof Button> & { busy: boolean; working: string }) {
  return (
    <Button type="button" variant="secondary" size="compact" className={className} {...props}>
      {busy ? (
        <>
          <Spinner className="size-3.5" />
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
      {meta && <span className="text-xs text-subtle-foreground">· {meta}</span>}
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
        <div className="pr-4 pb-3 pl-9">
          {description && (
            <p className="text-2sm leading-relaxed wrap-anywhere text-subtle-foreground">{description}</p>
          )}
          {actions && (
            <div className={cn("flex flex-wrap items-center gap-2", description && "mt-2")}>{actions}</div>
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
  const [catalogLimit, setCatalogLimit] = useState(POPULAR_LIMIT);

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

  const installed = installedQuery.data ?? EMPTY_INSTALLED;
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

  const groups = useMemo(() => groupBySource(filterInstalled(installed, filterText)), [installed, filterText]);
  const catalogEntries = catalogQuery.data ?? EMPTY_CATALOG;
  const shownCatalog = useMemo(() => catalogEntries.slice(0, catalogLimit), [catalogEntries, catalogLimit]);
  const repo = useMemo(() => repoToInstall(searchQuery, catalogEntries), [searchQuery, catalogEntries]);
  const installedLookup = useMemo(() => buildInstalledLookup(installed), [installed]);
  const catalogRows = useMemo(
    () => shownCatalog.map((entry) => ({
      entry,
      key: catalogEntryKey(entry),
      status: lookupCatalogStatus(installedLookup, entry),
    })),
    [shownCatalog, installedLookup],
  );

  return (
    <div className="flex flex-col">
      <SettingsToolbar>
        <Segmented
          role="tablist"
          label="Skills view"
          value={tab}
          onPick={setTab}
          options={[
            { id: "installed", label: `Installed (${installed.length})` },
            { id: "browse", label: "Browse" },
          ]}
        />
        <span className="text-xs text-subtle-foreground">Shared with every agent</span>
      </SettingsToolbar>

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
                <div className="flex flex-col items-center gap-2.5 px-4 py-6 text-center">
                  <p className="text-2sm text-subtle-foreground">No skills installed yet.</p>
                  <Button type="button" size="compact" onClick={() => setTab("browse")}>
                    Browse skills.sh
                  </Button>
                </div>
              )}
            </SettingsSection>
          ) : (
            <>
              <SettingsToolbar className="mt-4 flex-nowrap">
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
              </SettingsToolbar>

              {groups.length === 0 ? (
                <div className="px-4 py-6 text-center text-2sm md:px-6 text-subtle-foreground">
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
              setCatalogLimit(POPULAR_LIMIT);
            }}
            className="mt-4 flex flex-wrap items-center gap-2 px-4 md:px-6"
          >
            <SearchInput
              label="Search skills.sh or GitHub owner/repo"
              placeholder="Search skills or repo"
              value={searchDraft}
              onChange={setSearchDraft}
            />
            <Button type="submit" size="sm">Search</Button>
            {(searchQuery !== null || catalogQuery.isError) && (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => {
                  setSearchDraft("");
                  setSearchQuery(null);
                  setCatalogLimit(POPULAR_LIMIT);
                  if (catalogQuery.isError) void catalogQuery.refetch();
                }}
              >
                Popular
              </Button>
            )}
          </form>

          {catalogQuery.isPending ? (
            <SettingsSection title={searchQuery !== null ? `Searching for ${searchQuery}` : "Loading popular skills from skills.sh"}>
              <div className="flex items-center gap-2 px-4 py-3 text-2sm text-muted-foreground">
                <Spinner className="size-4" />
                Fetching catalog…
              </div>
            </SettingsSection>
          ) : catalogQuery.isError ? (
            <SettingsSection title="Could not load skills">
              <SettingRow label="Could not load skills" description={messageOf(catalogQuery.error)} />
            </SettingsSection>
          ) : (
            <SettingsSection
              title={searchQuery !== null ? `Results for ${searchQuery} (${catalogEntries.length})` : "Popular on skills.sh"}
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
                <>
                {catalogRows.map(({ entry, key, status }) => {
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
                })}
                {catalogEntries.length > shownCatalog.length && (
                  <div className="px-4 py-3">
                    <Button type="button" variant="ghost" size="compact" onClick={() => setCatalogLimit((limit) => limit + POPULAR_LIMIT)}>
                      Show more ({catalogEntries.length - shownCatalog.length} more)
                    </Button>
                  </div>
                )}
                </>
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
