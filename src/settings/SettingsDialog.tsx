import {
  Bell,
  Bot,
  FolderOpen,
  Info,
  LayoutGrid,
  MessagesSquare,
  Pencil,
  Plus,
  RefreshCw,
  Settings2,
  Smartphone,
  Trash2,
  type LucideIcon,
} from "lucide-react";
import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";

import { AddProjectDialog } from "@/components/AddProjectDialog";
import { DeviceIcon } from "@/components/DeviceIcon";
import { useNarrow } from "@/hooks/useMediaQuery";
import { messageOf } from "@/lib/errors";
import { cn } from "@/lib/utils";
import { usePlatform } from "@/platform/usePlatform";
import { api } from "@/runtime/api";
import { useAppStore } from "@/runtime/store";
import { registerCommands } from "@/shell/commands/registry";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/ui/dialog";
import { Input } from "@/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/ui/select";
import { Spinner } from "@/ui/spinner";

import { AboutSection } from "./AboutSection";
import { GeneralSection } from "./GeneralSection";
import { HarnessSection } from "./harness/HarnessSection";
import { NotificationsSection } from "./NotificationsSection";
import { SessionsSection } from "./SessionsSection";
import { SkillsSection } from "./skills/SkillsSection";
import { SettingRow, SettingsSection } from "./rows";
import { WorktreesSection } from "./WorktreesSection";
import { applyTheme, themeSetting } from "./settings.logic";

// `@xyflow/react` powers the live device network map; load it only when the Devices page opens.
const DevicesSection = lazy(() => import("./devices/DevicesSection").then((m) => ({ default: m.DevicesSection })));

type PageId = "general" | "sessions" | "harnesses" | "projects" | "skills" | "notifications" | "devices" | "about";

interface Page {
  id: PageId;
  label: string;
  blurb: string;
  icon: LucideIcon;
  /** Whether this page edits machine-specific settings (shows a device picker when multiple devices are connected). */
  perDevice: boolean;
}

/**
 * Settings, as the old app framed it: a 880×620 card over a dimmed window, a 200px rail with the version at its
 * foot, the page on the right under a heading and its blurb, and a footer that says how preferences are saved.
 */

const PAGES: Page[] = [
  {
    id: "general",
    label: "General",
    blurb: "Appearance syncs across all connected devices; the terminal shell stays per-device.",
    icon: Settings2,
    perDevice: true,
  },
  {
    id: "sessions",
    label: "Sessions",
    blurb: "What a new session starts with, how a running one behaves, and what happens at a usage limit.",
    icon: MessagesSquare,
    perDevice: false,
  },
  {
    id: "harnesses",
    label: "Harnesses",
    blurb: "Which coding agents this device runs, their models, and what each one can do.",
    icon: Bot,
    perDevice: true,
  },
  {
    id: "projects",
    label: "Projects",
    blurb: "The folders sessions run in on this device, the name each one shows, and the worktrees m4code made.",
    icon: FolderOpen,
    perDevice: true,
  },
  {
    id: "skills",
    label: "Skills",
    blurb: "The skill packages installed for your agents, synced globally across every connected device.",
    icon: LayoutGrid,
    perDevice: false,
  },
  {
    id: "notifications",
    label: "Notifications",
    blurb: "Which notices hosts send to the desktop, and the heads-up given to the model.",
    icon: Bell,
    perDevice: false,
  },
  {
    id: "devices",
    label: "Devices",
    blurb: "Live network map of your desktops, discovered peers, and paired web or mobile clients.",
    icon: Smartphone,
    perDevice: false,
  },
  {
    id: "about",
    label: "About",
    blurb: "The selected host and the client running this window.",
    icon: Info,
    perDevice: true,
  },
];

/** The projects page: the folders sessions run in on the selected device. */
function ProjectsPage({ hostId }: { hostId?: string | null }) {
  const platform = usePlatform();
  const environments = useAppStore((state) => state.environments);
  const projects = useAppStore((state) =>
    hostId && state.environments[hostId] ? state.environments[hostId].projects : state.projects,
  );
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);
  const [addingRemote, setAddingRemote] = useState(false);

  const targetEnv = hostId ? environments[hostId] : undefined;
  const pickFolder = platform?.kind === "desktop" && (targetEnv === undefined || targetEnv.isLocal) ? platform.pickFolder : null;

  const addProject = () => {
    if (pickFolder === null) {
      setAddingRemote(true);
      return;
    }
    void pickFolder()
      .then((folder) => (folder === null ? undefined : api.addProject(folder, hostId ?? null)))
      .catch((cause: unknown) => toast.error("Could not add the project", { description: messageOf(cause) }));
  };

  const rename = async () => {
    if (renaming === null || renaming.name.trim() === "") return;
    try {
      await api.updateProject(renaming.id, { name: renaming.name.trim() });
      setRenaming(null);
    } catch (cause) {
      toast.error("Could not rename the project", { description: messageOf(cause) });
    }
  };

  const remove = async (id: string, name: string) => {
    try {
      await api.removeProject(id);
      toast.success(`${name} removed`, { description: "Its sessions keep their transcripts." });
    } catch (cause) {
      toast.error("Could not remove the project", { description: messageOf(cause) });
    }
  };

  return (
    <>
      <SettingsSection
        title="Folders"
        footnote={
          projects.length === 0
            ? "No projects yet. Add the folder you work in, and its sessions group under it."
            : undefined
        }
      >
        {projects.map((project) => (
          <SettingRow
            key={project.id}
            label={
              renaming?.id === project.id ? (
                <Input
                  autoFocus
                  aria-label={`Rename ${project.name}`}
                  value={renaming.name}
                  onChange={(event) => setRenaming({ id: project.id, name: event.target.value })}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") void rename();
                    if (event.key === "Escape") setRenaming(null);
                  }}
                  onBlur={() => void rename()}
                  className="h-8 max-w-[220px] text-[14px]"
                />
              ) : (
                project.name
              )
            }
            description={<span className="block truncate font-mono">{project.path}</span>}
            control={
              <>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={`Rename ${project.name}`}
                  title="Rename"
                  onClick={() => setRenaming({ id: project.id, name: project.name })}
                >
                  <Pencil aria-hidden />
                </Button>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={`Remove ${project.name}`}
                  title="Remove"
                  onClick={() => void remove(project.id, project.name)}
                  className="hover:text-destructive"
                >
                  <Trash2 aria-hidden />
                </Button>
              </>
            }
          />
        ))}
        <div className="px-6 py-3">
          <Button variant="outline" size="sm" onClick={addProject} className="gap-1.5">
            <Plus aria-hidden className="size-3.5" />
            Add project…
          </Button>
        </div>
      </SettingsSection>
      <WorktreesSection hostId={hostId} />
      <AddProjectDialog open={addingRemote} onOpenChange={setAddingRemote} defaultHostId={hostId} />
    </>
  );
}

function PageContent({ page, hostId }: { page: PageId; hostId: string | null }) {
  switch (page) {
    case "general":
      return <GeneralSection hostId={hostId} />;
    case "sessions":
      return <SessionsSection />;
    case "harnesses":
      return <HarnessSection hostId={hostId} />;
    case "projects":
      return <ProjectsPage hostId={hostId} />;
    case "skills":
      return <SkillsSection />;
    case "notifications":
      return <NotificationsSection />;
    case "devices":
      return (
        <Suspense
          fallback={
            <div className="flex flex-1 items-center justify-center py-12 text-muted-foreground">
              <Spinner className="size-4" />
            </div>
          }
        >
          <DevicesSection />
        </Suspense>
      );
    case "about":
      return <AboutSection hostId={hostId} />;
  }
}

function RailButton({ entry, active, onSelect }: { entry: Page; active: boolean; onSelect: () => void }) {
  return (
    <button
      type="button"
      aria-current={active ? "page" : undefined}
      onClick={onSelect}
      className={cn(
        "flex h-8 cursor-pointer items-center gap-2.5 rounded-md px-3 text-left text-[14px] outline-none transition-colors",
        active ? "bg-row-active text-foreground" : "text-muted-foreground hover:bg-row-hover hover:text-foreground",
      )}
    >
      <entry.icon
        aria-hidden
        className={cn("size-4 shrink-0", active ? "text-primary" : "text-subtle-foreground")}
      />
      {entry.label}
    </button>
  );
}

function SettingsDialogBody({
  page,
  onSelectPage,
}: {
  page: PageId;
  onSelectPage: (page: PageId) => void;
}) {
  const narrow = useNarrow();
  const settings = useAppStore((state) => state.settings);
  const hostVersion = useAppStore((state) => state.welcome?.host.version ?? "");
  const environments = useAppStore((state) => state.environments);
  const primaryHostId = useAppStore((state) => state.primaryHostId);
  const theme = themeSetting(settings);

  const orderedEnvs = useMemo(
    () =>
      Object.values(environments).sort(
        (a, b) => Number(b.isLocal) - Number(a.isLocal) || a.name.localeCompare(b.name),
      ),
    [environments],
  );
  const [pickedHostId, setPickedHostId] = useState<string | null>(null);
  const selectedHostId =
    pickedHostId !== null && environments[pickedHostId] !== undefined
      ? pickedHostId
      : (primaryHostId ?? orderedEnvs[0]?.id ?? null);
  const multiDevice = orderedEnvs.length > 1;

  // The theme is the one setting this window applies itself; everything else the host acts on.
  useEffect(() => {
    applyTheme(theme);
  }, [theme]);

  const current = PAGES.find((candidate) => candidate.id === page) ?? PAGES[0]!;

  return (
    <div className={cn("flex min-h-0", narrow ? "h-[calc(100dvh-2rem)]" : "h-[min(620px,calc(100dvh-6rem))]")}>
      {narrow ? null : (
        <nav
          aria-label="Settings pages"
          className="flex w-[220px] shrink-0 flex-col border-r border-border bg-inset p-3.5"
        >
          <p className="px-2.5 pb-3 text-[15px] font-semibold tracking-tight text-foreground">Settings</p>
          <div className="flex flex-col gap-1">
            {PAGES.map((entry) => (
              <RailButton
                key={entry.id}
                entry={entry}
                active={entry.id === page}
                onSelect={() => onSelectPage(entry.id)}
              />
            ))}
          </div>
          <div className="mt-auto border-t border-border px-2.5 pt-2 text-[12px] font-medium text-subtle-foreground">
            m4code {hostVersion}
          </div>
        </nav>
      )}

      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <header className="flex shrink-0 flex-col gap-1 px-6 pt-5 pb-1">
          <div className="flex flex-wrap items-center justify-between gap-2 pr-6">
            <h2 className="text-[18px] font-medium tracking-tight text-foreground">{current.label}</h2>
            {multiDevice ? (
              current.perDevice && selectedHostId !== null ? (
                <Select value={selectedHostId} onValueChange={setPickedHostId}>
                  <SelectTrigger
                    size="sm"
                    aria-label="Settings device scope"
                    className="h-8 min-w-[160px] max-w-[220px] bg-card text-[13px]"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent align="end">
                    {orderedEnvs.map((env) => (
                      <SelectItem key={env.id} value={env.id} className="text-xs">
                        <span className="flex items-center gap-1.5">
                          <DeviceIcon name={env.name} isLocal={env.isLocal} className="size-[13px] shrink-0" />
                          <span className="truncate">{env.name}</span>
                        </span>
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              ) : (
                <Badge variant="secondary" className="h-6 gap-1 px-2 text-[12px] font-normal text-muted-foreground">
                  <RefreshCw aria-hidden className="size-[11px]" />
                  Synced across {orderedEnvs.length} devices
                </Badge>
              )
            ) : null}
          </div>
          <p className="text-[12.5px] text-muted-foreground">{current.blurb}</p>
          {narrow ? (
            <div className="-mx-6 mt-2 flex gap-1 overflow-x-auto px-6 pb-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
              {PAGES.map((entry) => (
                <button
                  key={entry.id}
                  type="button"
                  data-touch="off"
                  aria-current={entry.id === page ? "page" : undefined}
                  onClick={() => onSelectPage(entry.id)}
                  className={cn(
                    "flex h-8 shrink-0 items-center gap-1.5 rounded-md px-2.5 text-[13px] whitespace-nowrap",
                    entry.id === page ? "bg-row-active text-foreground" : "text-muted-foreground",
                  )}
                >
                  <entry.icon aria-hidden className="size-3 shrink-0" />
                  {entry.label}
                </button>
              ))}
            </div>
          ) : null}
        </header>

        <div className={cn("min-h-0 flex-1 overflow-y-auto pt-1 pb-5", page === "devices" && "flex flex-col")}>
          <PageContent page={page} hostId={selectedHostId} />
        </div>

        <footer className="flex shrink-0 items-center gap-3 border-t border-border px-6 py-3 text-[12px] text-subtle-foreground">
          {narrow ? null : (
            <span className="inline-flex items-center gap-1">
              <kbd className="rounded border border-border bg-muted px-1 py-px font-mono text-[11px]">Esc</kbd>
              close
            </span>
          )}
          <span className="ms-auto">
            {multiDevice
              ? "Shared settings sync across connected devices"
              : "Changes save as you make them"}
          </span>
        </footer>
      </div>
    </div>
  );
}

export function SettingsDialog() {
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState<PageId>("general");

  useEffect(
    () =>
      registerCommands([
        {
          id: "settings.open",
          title: "Settings",
          group: "General",
          shortcut: "mod+,",
          run: () => setOpen(true),
        },
        {
          id: "settings.devices",
          title: "Connect a machine",
          group: "Host",
          run: () => {
            setPage("devices");
            setOpen(true);
          },
        },
      ]),
    [],
  );

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="max-w-[min(880px,calc(100vw-2rem))] gap-0 overflow-hidden rounded-[12px] border-panel-border bg-background p-0 sm:max-w-[min(880px,calc(100vw-2rem))]">
        <DialogTitle className="sr-only">Settings</DialogTitle>
        <DialogDescription className="sr-only">Preferences for your connected hosts and this window.</DialogDescription>
        {open ? <SettingsDialogBody page={page} onSelectPage={setPage} /> : null}
      </DialogContent>
    </Dialog>
  );
}
