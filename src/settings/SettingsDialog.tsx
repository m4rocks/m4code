import { Bell, Bot, CalendarClock, Download, Info, Puzzle, Settings2, Smartphone, type LucideIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { GithubDialog } from "@/github/GithubDialog";
import { useNarrow } from "@/hooks/useMediaQuery";
import { useAppStore } from "@/runtime/store";
import { registerCommands } from "@/shell/commands";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/ui/dialog";
import { cn } from "@/lib/utils";

import { AboutSection } from "./AboutSection";
import { DevicesSection } from "./DevicesSection";
import { GeneralSection } from "./GeneralSection";
import { HarnessSection } from "./HarnessSection";
import { ImportSection } from "./ImportSection";
import { NotificationsSection } from "./NotificationsSection";
import { SchedulesSection } from "./SchedulesSection";
import { SkillsSection } from "./SkillsSection";
import { applyTheme, themeSetting } from "./settings.logic";

type PageId = "general" | "harnesses" | "skills" | "schedules" | "notifications" | "devices" | "import" | "about";

interface Page {
  id: PageId;
  label: string;
  blurb: string;
  icon: LucideIcon;
}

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
    id: "skills",
    label: "Skills",
    blurb: "The skill packages installed for your agents, and which are on.",
    icon: Puzzle,
  },
  {
    id: "schedules",
    label: "Schedules",
    blurb: "Prompts that start a session at a set time, once or on a repeat.",
    icon: CalendarClock,
  },
  {
    id: "notifications",
    label: "Notifications",
    blurb: "When the host speaks up about usage limits and hands a session on.",
    icon: Bell,
  },
  {
    id: "devices",
    label: "Devices",
    blurb: "The clients paired with this host, and a code to pair another one.",
    icon: Smartphone,
  },
  {
    id: "import",
    label: "Import",
    blurb: "Bring projects and sessions over from the previous m4code.",
    icon: Download,
  },
  {
    id: "about",
    label: "About",
    blurb: "The host behind this window and the client on this device.",
    icon: Info,
  },
];

function PageContent({ page }: { page: PageId }) {
  switch (page) {
    case "general":
      return <GeneralSection />;
    case "harnesses":
      return <HarnessSection />;
    case "skills":
      return <SkillsSection />;
    case "schedules":
      return <SchedulesSection />;
    case "notifications":
      return <NotificationsSection />;
    case "devices":
      return <DevicesSection />;
    case "import":
      return <ImportSection />;
    case "about":
      return <AboutSection />;
  }
}

function PageButton({
  entry,
  active,
  dense,
  onSelect,
}: {
  entry: Page;
  active: boolean;
  dense?: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      aria-current={active ? "page" : undefined}
      onClick={onSelect}
      className={cn(
        "flex cursor-pointer items-center gap-2 rounded-md px-2 text-muted-foreground outline-none transition-colors hover:bg-row-hover hover:text-foreground",
        dense ? "h-7 text-xs" : "h-8 text-sm",
        active && "bg-row-active text-foreground",
      )}
    >
      <entry.icon className={dense ? "size-3 shrink-0" : "size-3.5 shrink-0"} aria-hidden />
      {entry.label}
    </button>
  );
}

/**
 * Settings: one dialog over the host's own settings object, opened by `settings.open` (mod+,). The pages read
 * `useAppStore().settings` and write dot paths, so the host stays the one place the values live. It also renders
 * the GitHub dialog, so the shell has a single overlay component to mount.
 */
export function SettingsDialog() {
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState<PageId>("general");
  const narrow = useNarrow();
  const settings = useAppStore((state) => state.settings);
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
    <>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-[min(780px,calc(100vw-2rem))] gap-0 overflow-hidden p-0 sm:max-w-[min(780px,calc(100vw-2rem))]">
          <DialogTitle className="sr-only">Settings</DialogTitle>
          <DialogDescription className="sr-only">
            Preferences for this host and this window.
          </DialogDescription>

          <div className="flex h-[min(600px,calc(100vh-7rem))] min-h-0">
            {narrow ? null : (
              <nav
                aria-label="Settings pages"
                className="flex w-44 shrink-0 flex-col gap-0.5 border-r border-border bg-sidebar px-2 py-3"
              >
                <p className="px-2 pb-2 text-base font-medium tracking-tight text-foreground">Settings</p>
                {PAGES.map((entry) => (
                  <PageButton
                    key={entry.id}
                    entry={entry}
                    active={entry.id === page}
                    onSelect={() => setPage(entry.id)}
                  />
                ))}
              </nav>
            )}

            <div className="flex min-h-0 min-w-0 flex-1 flex-col">
              <header className="flex shrink-0 flex-col gap-1 px-5 pt-4">
                <h2 className="text-base font-medium tracking-tight text-foreground">{current.label}</h2>
                <p className="text-xs text-muted-foreground">{current.blurb}</p>
                {narrow ? (
                  <div className="mt-2 flex flex-wrap gap-1">
                    {PAGES.map((entry) => (
                      <PageButton
                        key={entry.id}
                        entry={entry}
                        active={entry.id === page}
                        dense
                        onSelect={() => setPage(entry.id)}
                      />
                    ))}
                  </div>
                ) : null}
              </header>
              <div className="min-h-0 flex-1 overflow-y-auto px-5 pt-2 pb-6">
                <PageContent page={page} />
              </div>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      <GithubDialog />
    </>
  );
}
