import { Bell, Bot, FolderOpen, Info, LayoutGrid, Pencil, Settings2, Smartphone, Trash2, type LucideIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";

import { useNarrow } from "@/hooks/useMediaQuery";
import { messageOf } from "@/lib/errors";
import { cn } from "@/lib/utils";
import { api } from "@/runtime/api";
import { useAppStore } from "@/runtime/store";
import { registerCommands } from "@/shell/commands";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/ui/dialog";
import { Input } from "@/ui/input";

import { AboutSection } from "./AboutSection";
import { DevicesSection } from "./DevicesSection";
import { GeneralSection } from "./GeneralSection";
import { HarnessSection } from "./HarnessSection";
import { NotificationsSection } from "./NotificationsSection";
import { SkillsSection } from "./SkillsSection";
import { applyTheme, themeSetting } from "./settings.logic";

type PageId = "general" | "harnesses" | "projects" | "skills" | "notifications" | "devices" | "about";

interface Page {
  id: PageId;
  label: string;
  blurb: string;
  icon: LucideIcon;
}

/**
 * Settings, as the old app framed it: a 880×620 card over a dimmed window, a 200px rail with the version at its
 * foot, the page on the right under a heading and its blurb, and a footer that says how preferences are saved.
 */

const PAGES: Page[] = [
  {
    id: "general",
    label: "General",
    blurb: "Theme, the shell the terminal starts, and how a session behaves on its own.",
    icon: Settings2,
  },
  {
    id: "harnesses",
    label: "Harnesses",
    blurb: "Which coding agents this host runs, and what a new session starts with.",
    icon: Bot,
  },
  {
    id: "projects",
    label: "Projects",
    blurb: "The folders sessions run in, and the name each one shows.",
    icon: FolderOpen,
  },
  {
    id: "skills",
    label: "Skills",
    blurb: "The skill packages installed for your agents, and which are on.",
    icon: LayoutGrid,
  },
  {
    id: "notifications",
    label: "Notifications",
    blurb: "Which notices the host sends to the desktop, and the heads-up it gives the model.",
    icon: Bell,
  },
  {
    id: "devices",
    label: "Devices",
    blurb: "The clients paired with this host, and a code to pair another one.",
    icon: Smartphone,
  },
  {
    id: "about",
    label: "About",
    blurb: "The host behind this window and the client on this device.",
    icon: Info,
  },
];

/** The projects page: the folders sessions run in, with the rename and remove the sidebar's menu used to offer. */
function ProjectsPage() {
  const projects = useAppStore((state) => state.projects);
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);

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
    <section className="mt-5 first:mt-1">
      <h3 className="px-3.5 pb-1 text-[10.5px] font-semibold text-subtle-foreground uppercase">Projects</h3>
      {projects.length === 0 ? (
        <p className="px-3.5 text-[11.5px] text-subtle-foreground">
          No projects yet. Add the folder you work in, and its sessions group under it.
        </p>
      ) : (
        <div className="divide-y divide-border">
          {projects.map((project) => (
            <div key={project.id} className="flex items-center justify-between gap-3 px-3.5 py-2.5">
              {renaming?.id === project.id ? (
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
                  className="h-7 max-w-[220px] text-[13px]"
                />
              ) : (
                <span className="min-w-0 truncate text-[13px]">{project.name}</span>
              )}
              <span className="min-w-0 flex-1 truncate text-right text-[11.5px] text-subtle-foreground">{project.path}</span>
              <span className="flex shrink-0 items-center gap-0.5">
                <button
                  type="button"
                  aria-label={`Rename ${project.name}`}
                  title="Rename"
                  onClick={() => setRenaming({ id: project.id, name: project.name })}
                  className="grid size-6 place-items-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-row-hover hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
                >
                  <Pencil aria-hidden className="size-3.5" />
                </button>
                <button
                  type="button"
                  aria-label={`Remove ${project.name}`}
                  title="Remove"
                  onClick={() => void remove(project.id, project.name)}
                  className="grid size-6 place-items-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-row-hover hover:text-destructive focus-visible:ring-1 focus-visible:ring-ring"
                >
                  <Trash2 aria-hidden className="size-3.5" />
                </button>
              </span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function PageContent({ page }: { page: PageId }) {
  switch (page) {
    case "general":
      return <GeneralSection />;
    case "harnesses":
      return <HarnessSection />;
    case "projects":
      return <ProjectsPage />;
    case "skills":
      return <SkillsSection />;
    case "notifications":
      return <NotificationsSection />;
    case "devices":
      return <DevicesSection />;
    case "about":
      return <AboutSection />;
  }
}

function RailButton({ entry, active, onSelect }: { entry: Page; active: boolean; onSelect: () => void }) {
  return (
    <button
      type="button"
      aria-current={active ? "page" : undefined}
      onClick={onSelect}
      className={cn(
        "flex h-[30px] cursor-pointer items-center gap-2.5 rounded-md px-2.5 text-left text-[13px] outline-none transition-colors",
        active ? "bg-row-active text-foreground" : "text-muted-foreground hover:bg-row-hover hover:text-foreground",
      )}
    >
      <entry.icon aria-hidden className={cn("size-[13.5px] shrink-0", active ? "text-primary" : "text-subtle-foreground")} />
      {entry.label}
    </button>
  );
}

export function SettingsDialog() {
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState<PageId>("general");
  const narrow = useNarrow();
  const settings = useAppStore((state) => state.settings);
  const hostVersion = useAppStore((state) => state.welcome?.host.version ?? "");
  const theme = themeSetting(settings);

  // The theme is the one setting this window applies itself; everything else the host acts on.
  useEffect(() => {
    applyTheme(theme);
  }, [theme]);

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
      ]),
    [],
  );

  const current = PAGES.find((candidate) => candidate.id === page) ?? PAGES[0];

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="max-w-[min(880px,calc(100vw-2rem))] gap-0 overflow-hidden rounded-[12px] border-panel-border bg-background p-0 sm:max-w-[min(880px,calc(100vw-2rem))]">
        <DialogTitle className="sr-only">Settings</DialogTitle>
        <DialogDescription className="sr-only">Preferences for this host and this window.</DialogDescription>

        <div className="flex h-[min(620px,calc(100vh-6rem))] min-h-0">
          {narrow ? null : (
            <nav
              aria-label="Settings pages"
              className="flex w-[200px] shrink-0 flex-col border-r border-border bg-inset px-3 pt-4 pb-2"
            >
              <p className="px-2.5 pb-3 text-[14px] font-semibold tracking-tight text-foreground">Settings</p>
              <div className="flex flex-col gap-px">
                {PAGES.map((entry) => (
                  <RailButton key={entry.id} entry={entry} active={entry.id === page} onSelect={() => setPage(entry.id)} />
                ))}
              </div>
              <div className="mt-auto border-t border-border px-2.5 pt-2 text-[11px] font-medium text-subtle-foreground">
                m4code {hostVersion}
              </div>
            </nav>
          )}

          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <header className="flex shrink-0 flex-col gap-1 px-3.5 pt-4">
              <h2 className="text-[17px] font-medium tracking-tight text-foreground">{current.label}</h2>
              <p className="text-[11.5px] text-muted-foreground">{current.blurb}</p>
              {narrow ? (
                <div className="mt-2 flex flex-wrap gap-1">
                  {PAGES.map((entry) => (
                    <button
                      key={entry.id}
                      type="button"
                      aria-current={entry.id === page ? "page" : undefined}
                      onClick={() => setPage(entry.id)}
                      className={cn(
                        "flex h-7 items-center gap-1.5 rounded-md px-2 text-[12px]",
                        entry.id === page ? "bg-row-active text-foreground" : "text-muted-foreground",
                      )}
                    >
                      <entry.icon aria-hidden className="size-3" />
                      {entry.label}
                    </button>
                  ))}
                </div>
              ) : null}
            </header>

            <div className="min-h-0 flex-1 overflow-y-auto pt-1 pb-5">
              <PageContent page={page} />
            </div>

            <footer className="flex shrink-0 items-center gap-3 border-t border-border px-3.5 py-2 text-[11px] text-subtle-foreground">
              <span className="inline-flex items-center gap-1">
                <kbd className="rounded border border-border bg-muted px-1 py-px font-mono text-[10px]">Esc</kbd>
                close
              </span>
              <span className="ms-auto">Changes save as you make them</span>
            </footer>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
