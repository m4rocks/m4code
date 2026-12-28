import {
  ArrowUpCircle,
  Bell,
  Bot,
  ChevronLeft,
  ChevronRight,
  FolderOpen,
  Info,
  LayoutGrid,
  MessagesSquare,
  Pencil,
  Plus,
  Search,
  Settings2,
  Smartphone,
  Trash2,
  TriangleAlert,
  X,
  type LucideIcon,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";

import { LazyBoundary } from "@/components/LazyBoundary";
import { lazyPart } from "@/lib/lazyPart";
import { AddProjectDialog } from "@/components/AddProjectDialog";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { useNarrow } from "@/hooks/useMediaQuery";
import { messageOf } from "@/lib/errors";
import { isImeKey } from "@/lib/ime";
import { cn } from "@/lib/utils";
import { usePlatform } from "@/platform/usePlatform";
import { api } from "@/runtime/api";
import { hostOffline, orderEnvironments, useAppStore } from "@/runtime/store";
import { Button } from "@/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/ui/dialog";
import { Input } from "@/ui/input";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/ui/input-group";
import { Spinner } from "@/ui/spinner";

import { AboutSection } from "./AboutSection";
import { fleetUpdateCounts, useFleetUpdates, type FleetUpdateCounts } from "./fleetUpdates";
import { GeneralSection } from "./GeneralSection";
import { HarnessSection } from "./harness/HarnessSection";
import { NotificationsSection } from "./NotificationsSection";
import { LocalScope, ScopeBadge, SettingRow, SettingsSection, type DeviceScope } from "./rows";
import { SessionsSection } from "./SessionsSection";
import { applyTheme, themeSetting } from "./settings.logic";
import type { PageId, PageMotion } from "./SettingsDialog";
import { searchSettings, type SettingMatch } from "./settingsIndex";
import { SkillsSection } from "./skills/SkillsSection";
import { UpdatesSection } from "./UpdatesSection";
import { WorktreesSection } from "./WorktreesSection";

const DevicesSection = lazyPart(() => import("./devices/DevicesSection").then((m) => m.DevicesSection));

type PageScope = "synced" | "perDevice" | "local" | "mixed" | "host" | "none";

interface Page {
  id: PageId;
  label: string;
  blurb: string;
  icon: LucideIcon;
  scope: PageScope;
}

const PAGES: Page[] = [
  { id: "general", label: "General", blurb: "How m4code looks and runs on this computer.", icon: Settings2, scope: "mixed" },
  { id: "sessions", label: "Sessions", blurb: "What a new session starts with, and what happens while it runs.", icon: MessagesSquare, scope: "synced" },
  { id: "harnesses", label: "Agents", blurb: "The coding agents on this device, their accounts, versions and models.", icon: Bot, scope: "perDevice" },
  { id: "projects", label: "Projects", blurb: "The folders your sessions run in, and the worktrees m4code made.", icon: FolderOpen, scope: "perDevice" },
  { id: "skills", label: "Skills", blurb: "Instructions your agents can load when a task needs them.", icon: LayoutGrid, scope: "synced" },
  { id: "notifications", label: "Notifications", blurb: "When m4code tells you about a session you are not looking at.", icon: Bell, scope: "synced" },
  { id: "devices", label: "Devices", blurb: "The computers, phones and browsers that share your sessions.", icon: Smartphone, scope: "none" },
  { id: "updates", label: "Updates", blurb: "m4code and coding-agent updates across your devices.", icon: ArrowUpCircle, scope: "none" },
  { id: "about", label: "About", blurb: "Version and details about this host and client.", icon: Info, scope: "host" },
];

function pageScopeLabel(scope: PageScope, multiDevice: boolean): string | null {
  switch (scope) {
    case "perDevice":
    case "local":
      return "Local only";
    case "synced":
      return multiDevice ? "Synced to every device" : null;
    case "mixed":
      return multiDevice ? "Synced & local only" : null;
    case "host":
    case "none":
      return null;
  }
}

function ProjectsPage({ hostId }: { hostId?: string | null }) {
  const platform = usePlatform();
  const local = useAppStore((s) => (hostId ? (s.environments[hostId]?.isLocal ?? true) : true));
  const projects = useAppStore((s) => (hostId && s.environments[hostId] ? s.environments[hostId].projects : s.projects));
  const failed = (title: string) => (cause: unknown) => void toast.error(title, { description: messageOf(cause) });
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);
  const [removing, setRemoving] = useState<{ id: string; name: string } | null>(null);
  const [addingRemote, setAddingRemote] = useState(false);

  const pickFolder = platform?.kind === "desktop" && local ? platform.pickFolder : null;

  const addProject = () => {
    if (!pickFolder) return setAddingRemote(true);
    void pickFolder()
      .then((folder) => (folder ? api.addProject(folder, hostId ?? null) : undefined))
      .catch(failed("Could not add the project"));
  };

  const rename = () => {
    const name = renaming?.name.trim();
    if (!renaming) return;
    if (!name || name === projects.find((project) => project.id === renaming.id)?.name) return setRenaming(null);
    void api
      .updateProject(renaming.id, { name })
      .then(() => setRenaming(null))
      .catch(failed("Could not rename the project"));
  };

  const remove = (id: string, name: string) => {
    void api
      .removeProject(id)
      .then(() => toast.success(`${name} removed`, { description: "Its sessions keep their transcripts." }))
      .catch(failed("Could not remove the project"));
  };

  return (
    <>
      <SettingsSection
        title="Folders"
        footnote={projects.length === 0 ? "No projects yet. Add the folder you work in, and its sessions group under it." : undefined}
      >
        {projects.map((project) => (
          <SettingRow
            key={project.id}
            label={
              renaming?.id === project.id ? (
                <Input
                  autoFocus
                  data-cancel-escape="true"
                  aria-label={`Rename ${project.name}`}
                  value={renaming.name}
                  onChange={(e) => setRenaming({ id: project.id, name: e.target.value })}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !isImeKey(e.nativeEvent)) e.currentTarget.blur();
                    if (e.key === "Escape") setRenaming(null);
                  }}
                  onBlur={rename}
                  className="h-8 max-w-[220px] text-[14px]"
                />
              ) : (
                project.name
              )
            }
            description={<span className="block truncate font-mono">{project.path}</span>}
            control={
              <>
                <Button variant="ghost" size="icon-xs" aria-label={`Rename ${project.name}`} title="Rename" onClick={() => setRenaming({ id: project.id, name: project.name })}>
                  <Pencil aria-hidden />
                </Button>
                <Button variant="ghost" size="icon-xs" aria-label={`Remove ${project.name}`} title="Remove" onClick={() => setRemoving({ id: project.id, name: project.name })} className="hover:text-destructive">
                  <Trash2 aria-hidden />
                </Button>
              </>
            }
          />
        ))}
        <div className="px-4 py-3">
          <Button variant="outline" size="sm" onClick={addProject} className="gap-1.5">
            <Plus aria-hidden className="size-3.5" />
            Add project…
          </Button>
        </div>
      </SettingsSection>
      <WorktreesSection hostId={hostId} />
      {removing && (
        <ConfirmDialog
          size="sm"
          title={`Remove ${removing.name}?`}
          action="Remove"
          variant="destructive"
          onConfirm={() => {
            remove(removing.id, removing.name);
            setRemoving(null);
          }}
          onCancel={() => setRemoving(null)}
        >
          This removes the folder from m4code. Files on disk and existing session transcripts stay untouched.
        </ConfirmDialog>
      )}
      <AddProjectDialog open={addingRemote} onOpenChange={setAddingRemote} defaultHostId={hostId} />
    </>
  );
}

function PageContent({ page, ...scope }: DeviceScope & { page: PageId }) {
  const { hostId } = scope;
  switch (page) {
    case "general": return <GeneralSection key={hostId ?? "primary"} {...scope} />;
    case "sessions": return <SessionsSection />;
    case "harnesses": return <HarnessSection key={hostId ?? "primary"} hostId={hostId} />;
    case "projects": return <ProjectsPage key={hostId ?? "primary"} hostId={hostId} />;
    case "skills": return <SkillsSection />;
    case "notifications": return <NotificationsSection />;
    case "devices":
      return (
        <LazyBoundary fallback={<div className="flex flex-1 items-center justify-center py-12 text-muted-foreground"><Spinner className="size-4" /></div>}>
          <DevicesSection {...scope} />
        </LazyBoundary>
      );
    case "updates": return <UpdatesSection {...scope} />;
    case "about": return <AboutSection hostId={hostId} />;
  }
}

function Scope({ scope, className, ...devices }: DeviceScope & { scope: PageScope; className?: string }) {
  if (scope === "local" || scope === "perDevice") {
    return (
      <div className={cn("flex items-center gap-1.5", className)}>
        {scope === "perDevice" ? <LocalScope {...devices} className="w-[160px] shrink-0" /> : <ScopeBadge />}
      </div>
    );
  }
  if (scope === "host") {
    return devices.envs.length > 1 ? (
      <div className={cn("flex items-center gap-1.5", className)}>
        <LocalScope {...devices} className="w-[160px] shrink-0" />
      </div>
    ) : null;
  }
  return scope === "synced" && devices.envs.length > 1 ? <ScopeBadge synced={devices.envs.length} className={className} /> : null;
}

/** Keeps cached settings readable while making it clear they came from before the host went away. */
function OfflineNotice({ name, page, cached }: { name: string; page: PageId; cached: boolean }) {
  const detail = cached
    ? `Showing ${page === "about" ? "information" : "settings"} from the last connection.`
    : page === "about"
      ? "No information from this host is available yet."
      : "No settings from this host are available yet.";
  return (
    <div
      role="status"
      className="flex shrink-0 items-start gap-2 border-b border-border/60 bg-notice px-4 py-2.5 text-[12.5px] leading-snug text-warning md:px-6"
    >
      <TriangleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0" />
      <p className="min-w-0">
        <span className="font-medium">{name} is offline.</span> {detail}
      </p>
    </div>
  );
}

export function SettingsDialogModal({
  open,
  reviewNumber,
  page,
  browsing,
  motion,
  onMotionEnd,
  onOpenChange,
  onSelectPage,
  onBrowse,
  onClose,
}: {
  open: boolean;
  reviewNumber: number;
  page: PageId;
  browsing: boolean;
  motion: PageMotion;
  onMotionEnd: () => void;
  onOpenChange: (next: boolean) => void;
  onSelectPage: (page: PageId) => void;
  onBrowse: () => void;
  onClose: () => void;
}) {
  const narrow = useNarrow();
  return (
    <Dialog ownHistory open={open} onOpenChange={onOpenChange}>
      <DialogContent
        showCloseButton={false}
        mobileDrawer={false}
        onEscapeKeyDown={(event) => {
          const active = document.activeElement;
          if (active instanceof HTMLInputElement && active.dataset.cancelEscape === "true") {
            event.preventDefault();
          }
        }}
        style={narrow ? { top: "var(--vv-top, 0px)" } : undefined}
        className={
          narrow
            ? "inset-0 top-0 left-0 h-[var(--vvh,100dvh)] w-full min-w-0 max-w-none translate-x-0 translate-y-0 gap-0 overflow-hidden rounded-none border-0 bg-background p-0 sm:max-w-none data-[state=open]:animate-[page-push-in_280ms_cubic-bezier(0.32,0.72,0,1)_both]"
            : "min-w-0 max-w-[min(960px,calc(100vw-2rem))] gap-0 overflow-hidden rounded-[12px] border-panel-border bg-background p-0 sm:max-w-[min(960px,calc(100vw-2rem))]"
        }
      >
        <DialogTitle className="sr-only">Settings</DialogTitle>
        <DialogDescription className="sr-only">Preferences for your connected hosts and this window.</DialogDescription>
        {open && (
          <SettingsDialogBody
            key={reviewNumber}
            page={page}
            browsing={browsing}
            motion={motion}
            onMotionEnd={onMotionEnd}
            onSelectPage={onSelectPage}
            onBrowse={onBrowse}
            onClose={onClose}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function UpdatesNavBadge({ counts }: { counts: FleetUpdateCounts }) {
  if (counts.readyCount > 0) {
    return (
      <span className="ms-auto grid min-w-4 place-items-center rounded-full bg-info px-1 text-[10px] font-semibold leading-4 text-info-foreground tabular-nums">
        {counts.readyCount}
      </span>
    );
  }
  if (counts.installingCount > 0 || counts.waitingCount > 0 || counts.errorCount > 0) {
    return (
      <span
        aria-hidden
        className={cn(
          "ms-auto size-2 shrink-0 rounded-full",
          counts.installingCount > 0 ? "bg-info" : counts.waitingCount > 0 ? "bg-warning" : "bg-destructive",
        )}
      />
    );
  }
  return null;
}

export function SettingsDialogBody({
  page,
  browsing,
  motion,
  onMotionEnd,
  onSelectPage,
  onBrowse,
  onClose,
}: {
  page: PageId;
  /** On a narrow screen, the list of pages shows instead of one page. */
  browsing: boolean;
  /** On a narrow screen, the page transition currently playing, if any. */
  motion: PageMotion;
  onMotionEnd: () => void;
  onSelectPage: (page: PageId) => void;
  onBrowse: () => void;
  onClose: () => void;
}) {
  const narrow = useNarrow();
  const platform = usePlatform();
  const settings = useAppStore((s) => s.settings);
  const hostVersion = useAppStore((s) => s.welcome?.host.version ?? "");
  const environments = useAppStore((s) => s.environments);
  const primaryHostId = useAppStore((s) => s.primaryHostId);
  const theme = themeSetting(settings);
  const updateCounts = fleetUpdateCounts(useFleetUpdates());

  const orderedEnvs = useMemo(() => orderEnvironments(environments), [environments]);
  const [pickedHostId, setPickedHostId] = useState<string | null>(null);
  const selectedHostId =
    pickedHostId !== null && environments[pickedHostId] !== undefined ? pickedHostId : (primaryHostId ?? orderedEnvs[0]?.id ?? null);
  const multiDevice = orderedEnvs.length > 1;

  useEffect(() => {
    applyTheme(theme);
  }, [theme]);

  const isWebClient = platform !== null && platform.kind !== "desktop";
  const scopeOf = (entry: Page): PageScope =>
    entry.id === "notifications" && isWebClient ? "mixed" : entry.scope;
  const current = PAGES.find((c) => c.id === page) ?? PAGES[0]!;
  const [query, setQuery] = useState("");
  const matches = useMemo(() => searchSettings(query), [query]);
  const jump = (match: SettingMatch) => {
    onSelectPage(match.page);
    // The page mounts with this press; its row is there on the next frame.
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const row = [...document.querySelectorAll<HTMLElement>("[data-setting]")].find((el) => el.dataset.setting === match.label);
      row?.scrollIntoView({ block: "center" });
      row?.animate([{ backgroundColor: "var(--row-active)" }, { backgroundColor: "transparent" }], { duration: 1600, easing: "ease-out" });
    }));
  };
  const devices: DeviceScope = { envs: orderedEnvs, hostId: selectedHostId, onPickHost: setPickedHostId };
  const primaryHost = primaryHostId !== null ? environments[primaryHostId] : undefined;
  const scopedHost =
    page === "general" || page === "harnesses" || page === "projects" || page === "about"
      ? selectedHostId !== null
        ? environments[selectedHostId]
        : undefined
      : page === "devices" || page === "updates"
        ? undefined
        : (primaryHost ?? (selectedHostId !== null ? environments[selectedHostId] : undefined));
  const offlineHost = scopedHost !== undefined && hostOffline(scopedHost.status) ? scopedHost : undefined;
  const content = <PageContent page={page} {...devices} />;

  if (narrow) {
    // The phone's page transition, matching `Shell`: a subsection pushes in from the right over the list, which
    // drifts left beneath it, and the back button reverses both. Both pages stay mounted during the transition; the
    // list is absolute under the subsection. A back gesture (`popstate`) is not animated: the system animates it.
    const showList = browsing || motion !== null;
    const showDetail = !browsing || motion !== null;
    return (
      <div className="relative flex min-h-0 min-w-0 flex-col" style={{ height: "var(--vvh, 100dvh)" }}>
        {showDetail ? (
          <div
            inert={browsing}
            className={cn(
              "flex min-h-0 min-w-0 flex-1 flex-col bg-background pt-[env(safe-area-inset-top)]",
              motion !== null && "relative z-20 shadow-[-8px_0_24px_rgb(0_0_0/0.28)]",
              motion === "push" && "animate-[page-push-in_280ms_cubic-bezier(0.32,0.72,0,1)_both]",
              motion === "pop" && "animate-[page-pop-out_240ms_cubic-bezier(0.32,0.72,0,1)_both]",
            )}
            onAnimationEnd={(event) => {
              if (event.target === event.currentTarget) onMotionEnd();
            }}
          >
            <header className="flex min-h-14 shrink-0 items-center gap-1.5 px-2.5 py-1.5">
              <Button variant="ghost" size="icon" aria-label="All settings" onClick={onBrowse}>
                <ChevronLeft aria-hidden className="size-5" />
              </Button>
              <h2 className="min-w-0 truncate text-[17px] font-semibold tracking-tight text-foreground">{current.label}</h2>
              <Button variant="ghost" size="icon" aria-label="Close settings" onClick={onClose} className="ms-auto">
                <X aria-hidden className="size-5" />
              </Button>
            </header>
            {offlineHost !== undefined ? <OfflineNotice name={offlineHost.name} page={page} cached={offlineHost.welcome !== null} /> : null}
            <div
              className={cn(
                "scroll-thumb min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain [touch-action:pan-y] pb-[calc(env(safe-area-inset-bottom)+1.5rem)]",
                page === "devices" && "flex flex-col",
              )}
            >
              <div className="flex flex-col gap-3 px-4 pt-4 pb-2">
                <p className="text-[13px] leading-relaxed text-muted-foreground">{current.blurb}</p>
                <Scope scope={scopeOf(current)} {...devices} />
              </div>
              {content}
            </div>
          </div>
        ) : null}
        {showList ? (
          <div
            inert={!browsing}
            className={cn(
              "absolute inset-0 z-10 flex min-h-0 flex-col bg-background pt-[env(safe-area-inset-top)]",
              motion === "push" && "animate-[page-push-under_280ms_cubic-bezier(0.32,0.72,0,1)_both]",
              motion === "pop" && "animate-[page-pop-under_240ms_cubic-bezier(0.32,0.72,0,1)_both]",
            )}
          >
            <header className="flex min-h-14 shrink-0 items-center gap-1.5 px-2.5 py-1.5">
              <h2 className="px-2 text-[17px] font-semibold tracking-tight text-foreground">Settings</h2>
              <Button variant="ghost" size="icon" aria-label="Close settings" onClick={onClose} className="ms-auto">
                <X aria-hidden className="size-5" />
              </Button>
            </header>
            <div className="scroll-thumb min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain [touch-action:pan-y] pb-[calc(env(safe-area-inset-bottom)+1.5rem)]">
              <nav aria-label="Settings pages" className="p-4">
                <div className="overflow-hidden rounded-xl bg-card">
                  {PAGES.map((entry) => {
                    const scopeLabel = pageScopeLabel(scopeOf(entry), multiDevice);
                    return (
                    <button
                      key={entry.id}
                      type="button"
                      onClick={() => onSelectPage(entry.id)}
                      className="flex min-h-[60px] w-full items-center gap-3.5 px-4 py-3.5 text-left transition-colors active:bg-row-active"
                    >
                      <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted">
                        <entry.icon aria-hidden className="size-[18px] text-muted-foreground" />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block text-[15px] font-medium leading-snug text-foreground">{entry.label}</span>
                        {scopeLabel !== null && (
                          <span className="mt-0.5 block text-[13px] leading-snug text-subtle-foreground">{scopeLabel}</span>
                        )}
                      </span>
                      {entry.id === "updates" && <UpdatesNavBadge counts={updateCounts} />}
                      <ChevronRight aria-hidden className="size-4 shrink-0 text-subtle-foreground" />
                    </button>
                    );
                  })}
                </div>
                <p className="mt-4 text-center text-[12.5px] text-subtle-foreground">m4code {hostVersion}</p>
              </nav>
            </div>
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div className="flex h-[min(720px,calc(100dvh-6rem))] min-h-0 min-w-0">
      <nav aria-label="Settings pages" className="flex w-[220px] shrink-0 flex-col bg-sidebar px-3.5 pt-4 pb-3.5">
        <p className="mb-2 flex h-8 items-center px-2.5 text-[15px] font-semibold tracking-tight text-foreground">Settings</p>
        <InputGroup className="mb-3 h-8 rounded-md border-transparent bg-inset shadow-none">
          <InputGroupAddon align="inline-start" className="pl-2.5">
            <Search aria-hidden className="size-[13px] text-subtle-foreground" />
          </InputGroupAddon>
          <InputGroupInput type="search" value={query} data-cancel-escape={query !== "" ? "true" : undefined} onChange={(event) => setQuery(event.target.value)} aria-label="Search settings" placeholder="Search"
            onKeyDown={(event) => {
              if (event.key === "Enter" && matches[0]) jump(matches[0]);
              if (event.key === "Escape" && query !== "") {
                event.stopPropagation();
                event.preventDefault();
                setQuery("");
              }
            }}
            className="h-full px-2 text-[13.5px] placeholder:text-subtle-foreground" />
        </InputGroup>
        {query.trim() !== "" ? (
          <div className="flex min-h-0 flex-col gap-0.5 overflow-y-auto" aria-label="Matching settings" role="group">
            {matches.map((match) => (
              <button key={`${match.page}:${match.label}`} type="button" onClick={() => jump(match)}
                className="flex cursor-pointer flex-col rounded-md px-3 py-1.5 text-left outline-none transition-colors hover:bg-row-hover focus-visible:ring-1 focus-visible:ring-ring">
                <span className="text-[13.5px] leading-snug text-foreground">{match.label}</span>
                <span className="text-[12.5px] text-subtle-foreground">{PAGES.find((entry) => entry.id === match.page)?.label}</span>
              </button>
            ))}
            {matches.length === 0 && <p className="px-3 py-1.5 text-[13px] text-muted-foreground">No setting matches.</p>}
          </div>
        ) : <div className="flex flex-col gap-1">
          {PAGES.map((entry) => {
            const active = entry.id === page;
            return (
              <button
                key={entry.id}
                type="button"
                aria-current={active ? "page" : undefined}
                onClick={() => onSelectPage(entry.id)}
                className={cn(
                  "flex h-8 cursor-pointer items-center gap-2.5 rounded-md px-3 text-left text-[14px] outline-none transition-colors",
                  active ? "bg-row-active text-foreground" : "text-muted-foreground hover:bg-row-hover hover:text-foreground",
                )}
              >
                <entry.icon aria-hidden className={cn("size-4 shrink-0", active ? "text-primary" : "text-subtle-foreground")} />
                <span className="truncate">{entry.label}</span>
                {entry.id === "updates" && <UpdatesNavBadge counts={updateCounts} />}
              </button>
            );
          })}
        </div>}
        <div className="mt-auto px-2.5 pt-2 text-[12.5px] font-medium text-subtle-foreground">
          m4code {hostVersion}
        </div>
      </nav>

      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <header className="flex shrink-0 flex-col gap-1 px-6 pt-4 pb-2.5">
          <div className="flex h-8 items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-3">
              <h2 className="min-w-0 truncate text-[18px] font-semibold tracking-tight text-foreground">{current.label}</h2>
              <Scope scope={scopeOf(current)} {...devices} className="shrink-0" />
            </div>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Close settings"
              onClick={onClose}
              className="text-muted-foreground hover:text-foreground"
            >
              <X aria-hidden className="size-4" />
            </Button>
          </div>
          <p className="text-[13px] text-muted-foreground">{current.blurb}</p>
        </header>
        {offlineHost !== undefined ? <OfflineNotice name={offlineHost.name} page={page} cached={offlineHost.welcome !== null} /> : null}

        <div
          key={page}
          className={cn(
            "scroll-thumb min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto pt-3 pb-8 animate-in fade-in-0 duration-150",
            "[mask-image:linear-gradient(to_bottom,black_calc(100%-2rem),transparent)]",
            page === "devices" && "flex flex-col pt-0",
          )}
        >
          {content}
        </div>

        <footer className="flex shrink-0 items-center gap-3 px-6 py-3 text-[12.5px] text-subtle-foreground">
          <span className="inline-flex items-center gap-1">
            <kbd className="rounded bg-muted px-1 py-px font-mono text-[12px]">Esc</kbd>
            close
          </span>
          <span className="ms-auto">
            {page === "about" || page === "devices" || page === "updates" ? null : multiDevice ? "Shared settings sync across connected devices" : "Changes save as you make them"}
          </span>
        </footer>
      </div>
    </div>
  );
}
