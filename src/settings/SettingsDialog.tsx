import {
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
  X,
  type LucideIcon,
} from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

import { AddProjectDialog } from "@/components/AddProjectDialog";
import { useNarrow } from "@/hooks/useMediaQuery";
import { messageOf } from "@/lib/errors";
import { cn } from "@/lib/utils";
import { usePlatform } from "@/platform/usePlatform";
import { api } from "@/runtime/api";
import { useAppStore } from "@/runtime/store";
import { registerCommands } from "@/shell/commands/registry";
import { ignoreNextNavPop, setSettingsHistoryActive } from "@/shell/useMobileNavigation";
import { Button } from "@/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/ui/dialog";
import { Input } from "@/ui/input";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/ui/input-group";
import { Spinner } from "@/ui/spinner";

import { AboutSection } from "./AboutSection";
import { GeneralSection } from "./GeneralSection";
import { NotificationsSection } from "./NotificationsSection";
import { SessionsSection } from "./SessionsSection";
import { WorktreesSection } from "./WorktreesSection";
import { useUpdateChecks } from "./updates";
import { HarnessSection } from "./harness/HarnessSection";
import { DeviceScopeSelect, ScopeBadge, SettingRow, SettingsSection, type SettingsEnv } from "./rows";
import { applyTheme, themeSetting } from "./settings.logic";
import { searchSettings, type SettingMatch } from "./settingsIndex";
import { SkillsSection } from "./skills/SkillsSection";

const DevicesSection = lazy(() => import("./devices/DevicesSection").then((m) => ({ default: m.DevicesSection })));

export type PageId = "general" | "sessions" | "harnesses" | "projects" | "skills" | "notifications" | "devices" | "about";

type PageScope = "synced" | "perDevice" | "local" | "mixed" | "none";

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
  { id: "about", label: "About", blurb: "Version, updates and this computer's details.", icon: Info, scope: "local" },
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
    case "none":
      return null;
  }
}

function ProjectsPage({ hostId }: { hostId?: string | null }) {
  const platform = usePlatform();
  const environments = useAppStore((s) => s.environments);
  const projects = useAppStore((s) => (hostId && s.environments[hostId] ? s.environments[hostId].projects : s.projects));
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);
  const [addingRemote, setAddingRemote] = useState(false);

  const targetEnv = hostId ? environments[hostId] : undefined;
  const pickFolder = platform?.kind === "desktop" && (!targetEnv || targetEnv.isLocal) ? platform.pickFolder : null;

  const addProject = () => {
    if (!pickFolder) return setAddingRemote(true);
    void pickFolder()
      .then((folder) => (folder ? api.addProject(folder, hostId ?? null) : undefined))
      .catch((cause: unknown) => toast.error("Could not add the project", { description: messageOf(cause) }));
  };

  const rename = async () => {
    if (!renaming || !renaming.name.trim()) return;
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
        footnote={projects.length === 0 ? "No projects yet. Add the folder you work in, and its sessions group under it." : undefined}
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
                  onChange={(e) => setRenaming({ id: project.id, name: e.target.value })}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void rename();
                    if (e.key === "Escape") setRenaming(null);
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
                <Button variant="ghost" size="icon-xs" aria-label={`Rename ${project.name}`} title="Rename" onClick={() => setRenaming({ id: project.id, name: project.name })}>
                  <Pencil aria-hidden />
                </Button>
                <Button variant="ghost" size="icon-xs" aria-label={`Remove ${project.name}`} title="Remove" onClick={() => void remove(project.id, project.name)} className="hover:text-destructive">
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
      <AddProjectDialog open={addingRemote} onOpenChange={setAddingRemote} defaultHostId={hostId} />
    </>
  );
}

function PageContent({
  page,
  envs,
  hostId,
  onPickHost,
}: {
  page: PageId;
  envs: SettingsEnv[];
  hostId: string | null;
  onPickHost: (id: string) => void;
}) {
  switch (page) {
    case "general": return <GeneralSection key={hostId ?? "primary"} envs={envs} hostId={hostId} onPickHost={onPickHost} />;
    case "sessions": return <SessionsSection />;
    case "harnesses": return <HarnessSection key={hostId ?? "primary"} hostId={hostId} />;
    case "projects": return <ProjectsPage key={hostId ?? "primary"} hostId={hostId} />;
    case "skills": return <SkillsSection />;
    case "notifications": return <NotificationsSection />;
    case "devices":
      return (
        <Suspense fallback={<div className="flex flex-1 items-center justify-center py-12 text-muted-foreground"><Spinner className="size-4" /></div>}>
          <DevicesSection />
        </Suspense>
      );
    case "about": return <AboutSection />;
  }
}

/**
 * Quiet page-level scope badge: `Local only` for device-local pages (paired with a device picker when multiple
 * devices are connected), `Synced to N devices` for shared pages. Mixed pages put the same badges on each section.
 */
function Scope({
  scope,
  envs,
  hostId,
  onPickHost,
  className,
}: {
  scope: PageScope;
  envs: SettingsEnv[];
  hostId: string | null;
  onPickHost: (id: string) => void;
  className?: string;
}) {
  if (scope === "local" || scope === "perDevice") {
    return (
      <div className={cn("flex items-center gap-1.5", className)}>
        <ScopeBadge
          compact
          kind="local"
          label="Local only"
          title="These settings stay on this device and do not sync"
        />
        {scope === "perDevice" && envs.length > 1 && hostId !== null ? (
          <DeviceScopeSelect
            envs={envs}
            hostId={hostId}
            onPickHost={onPickHost}
            compact
            className="w-[160px] shrink-0"
          />
        ) : null}
      </div>
    );
  }
  if (scope === "synced" && envs.length > 1) {
    return (
      <ScopeBadge
          compact
        kind="synced"
        label={`Synced to ${envs.length} devices`}
        title="These settings are the same on every connected device"
        className={className}
      />
    );
  }
  return null;
}

function SettingsDialogBody({
  page,
  browsing,
  onSelectPage,
  onBrowse,
  onClose,
}: {
  page: PageId;
  /** On a narrow screen, the list of pages shows instead of one page. */
  browsing: boolean;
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

  const orderedEnvs = useMemo(
    () => Object.values(environments).sort((a, b) => Number(b.isLocal) - Number(a.isLocal) || a.name.localeCompare(b.name)),
    [environments],
  );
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
  const currentScope = scopeOf(current);
  const [query, setQuery] = useState("");
  const bootable = useAppStore((s) => s.welcome?.host.capabilities.includes("start-before-sign-in") ?? false);
  const matches = useMemo(() => searchSettings(query).filter((match) => bootable || match.label !== "Start before sign-in"), [query, bootable]);
  const jump = (match: SettingMatch) => {
    onSelectPage(match.page);
    // The page mounts with this press; its row is there on the next frame.
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const row = [...document.querySelectorAll<HTMLElement>("[data-setting]")].find((el) => el.dataset.setting === match.label);
      row?.scrollIntoView({ block: "center" });
      row?.animate([{ backgroundColor: "var(--row-active)" }, { backgroundColor: "transparent" }], { duration: 1600, easing: "ease-out" });
    }));
  };
  const content = (
    <PageContent page={page} envs={orderedEnvs} hostId={selectedHostId} onPickHost={setPickedHostId} />
  );

  if (narrow) {
    // A full-screen sheet with one plain scroller, as a phone's own settings are: a list of pages, then the page.
    return (
      <div
        className="flex min-h-0 min-w-0 flex-col pt-[env(safe-area-inset-top)]"
        style={{ height: "var(--vvh, 100dvh)" }}
      >
        <header className="flex min-h-14 shrink-0 items-center gap-1.5 px-2.5 py-1.5">
          {browsing ? (
            <h2 className="px-2 text-[17px] font-semibold tracking-tight text-foreground">Settings</h2>
          ) : (
            <>
              <Button variant="ghost" size="icon" aria-label="All settings" onClick={onBrowse}>
                <ChevronLeft aria-hidden className="size-5" />
              </Button>
              <h2 className="min-w-0 truncate text-[17px] font-semibold tracking-tight text-foreground">{current.label}</h2>
            </>
          )}
          <Button variant="ghost" size="icon" aria-label="Close settings" onClick={onClose} className="ms-auto">
            <X aria-hidden className="size-5" />
          </Button>
        </header>
        <div
          className={cn(
            "scroll-thumb min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain [touch-action:pan-y] pb-[calc(env(safe-area-inset-bottom)+1.5rem)]",
            !browsing && page === "devices" && "flex flex-col",
          )}
        >
          {browsing ? (
            <nav aria-label="Settings pages" className="p-4">
              <div className="overflow-hidden rounded-xl bg-card">
                {PAGES.map((entry) => (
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
                      {pageScopeLabel(scopeOf(entry), multiDevice) !== null && (
                        <span className="mt-0.5 block text-[13px] leading-snug text-subtle-foreground">
                          {pageScopeLabel(scopeOf(entry), multiDevice)}
                        </span>
                      )}
                    </span>
                    <ChevronRight aria-hidden className="size-4 shrink-0 text-subtle-foreground" />
                  </button>
                ))}
              </div>
              <p className="mt-4 text-center text-[12.5px] text-subtle-foreground">m4code {hostVersion}</p>
            </nav>
          ) : (
            <>
              <div className="flex flex-col gap-3 px-4 pt-4 pb-2">
                <p className="text-[13px] leading-relaxed text-muted-foreground">{current.blurb}</p>
                <Scope scope={currentScope} envs={orderedEnvs} hostId={selectedHostId} onPickHost={setPickedHostId} />
              </div>
              {content}
            </>
          )}
        </div>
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
          <InputGroupInput type="search" value={query} onChange={(event) => setQuery(event.target.value)} aria-label="Search settings" placeholder="Search"
            onKeyDown={(event) => {
              if (event.key === "Enter" && matches[0]) jump(matches[0]);
              // The first Esc clears the search; the next closes the dialog.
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
                {entry.label}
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
              <Scope scope={currentScope} envs={orderedEnvs} hostId={selectedHostId} onPickHost={setPickedHostId} className="shrink-0" />
            </div>
            <div className="flex shrink-0 items-center gap-2">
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
          </div>
          <p className="text-[13px] text-muted-foreground">{current.blurb}</p>
        </header>

        <div
          key={page}
          className={cn(
            "scroll-thumb min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto pt-3 pb-8 animate-in fade-in-0 duration-150",
            // Rows fade out at the foot rather than stop at a hard edge, so a longer page reads as one that scrolls.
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
            {page === "about" || page === "devices" ? null : multiDevice ? "Shared settings sync across connected devices" : "Changes save as you make them"}
          </span>
        </footer>
      </div>
    </div>
  );
}

interface SettingsHistoryEntry {
  page: PageId;
  browsing: boolean;
  depth: number;
}

function readSettingsHistory(): SettingsHistoryEntry | null {
  try {
    const raw = (window.history.state as { m4codeSettings?: unknown } | null)?.m4codeSettings;
    if (!raw || typeof raw !== "object") return null;
    const entry = raw as Partial<SettingsHistoryEntry>;
    if (typeof entry.page === "string" && PAGES.some((p) => p.id === entry.page)) {
      return {
        page: entry.page as PageId,
        browsing: Boolean(entry.browsing),
        depth: typeof entry.depth === "number" && entry.depth >= 1 ? entry.depth : 1,
      };
    }
  } catch {
    // Restricted history environment.
  }
  return null;
}

function pushSettingsHistory(entry: SettingsHistoryEntry): void {
  try {
    const base =
      window.history.state && typeof window.history.state === "object"
        ? (window.history.state as Record<string, unknown>)
        : {};
    window.history.pushState({ ...base, m4codeSettings: entry }, "");
  } catch {
    // Restricted history environment.
  }
}

export function SettingsDialog() {
  const narrow = useNarrow();
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState<PageId>("general");
  const [browsing, setBrowsing] = useState(true);
  const ignoringPopsRef = useRef(0);

  useEffect(() => {
    setSettingsHistoryActive(open);
    return () => setSettingsHistoryActive(false);
  }, [open]);

  const openSettings = useCallback((nextPage: PageId, nextBrowsing: boolean) => {
    const current = readSettingsHistory();
    const depth = current ? current.depth + 1 : 1;
    pushSettingsHistory({ page: nextPage, browsing: nextBrowsing, depth });
    setPage(nextPage);
    setBrowsing(nextBrowsing);
    setOpen(true);
  }, []);

  const [reviewNumber, setReviewNumber] = useState(0);
  const reviewUpdates = useCallback((page: PageId) => {
    setReviewNumber((n) => n + 1);
    openSettings(page, false);
  }, [openSettings]);
  useUpdateChecks(reviewUpdates);

  const closeSettings = useCallback(() => {
    setOpen(false);
    const current = readSettingsHistory();
    if (current) {
      try {
        ignoringPopsRef.current += 1;
        ignoreNextNavPop();
        window.history.go(-current.depth);
      } catch {
        // Restricted history environment.
      }
    }
  }, []);

  const selectPage = useCallback((next: PageId) => {
    const current = readSettingsHistory();
    if (!current || current.page !== next || current.browsing) {
      pushSettingsHistory({ page: next, browsing: false, depth: (current?.depth ?? 0) + 1 });
    }
    setPage(next);
    setBrowsing(false);
  }, []);

  const browsePages = useCallback(() => {
    const current = readSettingsHistory();
    if (current && current.depth > 1) {
      try {
        window.history.back();
        return;
      } catch {
        // Fall back to direct state update.
      }
    }
    pushSettingsHistory({ page, browsing: true, depth: (current?.depth ?? 0) + 1 });
    setBrowsing(true);
  }, [page]);

  useEffect(() => {
    const onPopState = () => {
      if (ignoringPopsRef.current > 0) {
        ignoringPopsRef.current -= 1;
        return;
      }
      const entry = readSettingsHistory();
      if (entry) {
        setPage(entry.page);
        setBrowsing(entry.browsing);
        setOpen(true);
      } else {
        setOpen(false);
      }
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  useEffect(
    () =>
      registerCommands([
        {
          id: "settings.open",
          title: "Settings",
          group: "General",
          shortcut: "mod+,",
          run: () => openSettings(page, true),
        },
        {
          id: "settings.devices",
          title: "Connect a machine",
          group: "Host",
          run: () => openSettings("devices", false),
        },
        {
          id: "settings.harnesses",
          title: "Manage coding agents",
          group: "General",
          run: () => openSettings("harnesses", false),
        },
      ]),
    [openSettings, page],
  );

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (next) openSettings(page, true);
        else closeSettings();
      }}
    >
      <DialogContent
        showCloseButton={false}
        mobileDrawer={false}
        style={narrow ? { top: "var(--vv-top, 0px)" } : undefined}
        className={
          narrow
            ? "inset-0 top-0 left-0 h-[var(--vvh,100dvh)] w-full min-w-0 max-w-none translate-x-0 translate-y-0 gap-0 overflow-hidden rounded-none border-0 bg-background p-0 sm:max-w-none data-[state=open]:zoom-in-100 data-[state=open]:slide-in-from-bottom-6"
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
            onSelectPage={selectPage}
            onBrowse={browsePages}
            onClose={closeSettings}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}
