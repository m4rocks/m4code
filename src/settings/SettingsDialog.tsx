import { useCallback, useEffect, useState } from "react";

import { LazyBoundary } from "@/components/LazyBoundary";
import { useNarrow } from "@/hooks/useMediaQuery";
import { pushHistoryEntry } from "@/lib/backEntries";
import { isHarness } from "@/lib/harness";
import { lazyWarm } from "@/lib/warm";
import type { Harness } from "@/protocol/Harness";
import { registerCommands } from "@/shell/commands/registry";
import { listenForOpenedNotices } from "@/shell/launchIntent";

import { useUpdateChecks } from "./updates";

const SettingsDialogModal = lazyWarm(() => import("./SettingsDialogBody").then((m) => m.SettingsDialogModal));

export type PageId = "general" | "sessions" | "harnesses" | "projects" | "skills" | "notifications" | "devices" | "updates" | "about";

/** The phone's page transition: a subsection pushes in over the list, and the back button pops it off. */
export type PageMotion = "push" | "pop" | null;

const PAGE_IDS: ReadonlySet<string> = new Set<PageId>([
  "general",
  "sessions",
  "harnesses",
  "projects",
  "skills",
  "notifications",
  "devices",
  "updates",
  "about",
]);

interface SettingsHistoryEntry {
  page: PageId;
  browsing: boolean;
  depth: number;
  agent: Harness | null;
}

function readSettingsHistory(): SettingsHistoryEntry | null {
  try {
    const raw = (window.history.state as { m4codeSettings?: unknown } | null)?.m4codeSettings;
    if (!raw || typeof raw !== "object") return null;
    const entry = raw as Partial<SettingsHistoryEntry>;
    if (typeof entry.page === "string" && PAGE_IDS.has(entry.page)) {
      return {
        page: entry.page as PageId,
        browsing: Boolean(entry.browsing),
        depth: typeof entry.depth === "number" && Number.isSafeInteger(entry.depth) && entry.depth >= 1 ? entry.depth : 1,
        agent: entry.page === "harnesses" && !entry.browsing && typeof entry.agent === "string" && isHarness(entry.agent) ? entry.agent : null,
      };
    }
  } catch {
    // Restricted history environment.
  }
  return null;
}

/** Adds a step to the browser's history, so its back button walks the pages; `depth` is how many are Settings' own. */
function pushSettingsHistory(page: PageId, browsing: boolean, agent: Harness | null = null): void {
  const current = readSettingsHistory();
  if (current?.page === page && current.browsing === browsing && current.agent === agent) return;
  pushHistoryEntry({ m4codeSettings: { page, browsing, agent, depth: (current?.depth ?? 0) + 1 } });
}

export function SettingsDialog() {
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState<PageId>("general");
  const [agent, setAgent] = useState<Harness | null>(null);
  const [browsing, setBrowsing] = useState(true);
  const [motion, setMotion] = useState<PageMotion>(null);
  const narrow = useNarrow();

  const openSettings = useCallback((nextPage: PageId, nextBrowsing: boolean) => {
    // Shortcuts land on the requested page, with the same parent as a tap in the list.
    const current = readSettingsHistory();
    if (narrow && !nextBrowsing && !current?.browsing && (current?.page !== nextPage || current.agent)) {
      pushSettingsHistory(nextPage, true);
    }
    pushSettingsHistory(nextPage, nextBrowsing);
    setAgent(null);
    setPage(nextPage);
    setBrowsing(nextBrowsing);
    setMotion(null);
    setOpen(true);
  }, [narrow]);

  useUpdateChecks();

  const closeSettings = useCallback(() => {
    if (!open) return;
    setOpen(false);
    setMotion(null);
    const current = readSettingsHistory();
    if (current) {
      try {
        window.history.go(-current.depth);
      } catch {
        // Restricted history environment.
      }
    }
  }, [open]);

  // The session a notice opens would come up behind the dialog. A phone's own page history cannot take both moves at once.
  useEffect(() => (narrow ? undefined : listenForOpenedNotices(closeSettings)), [narrow, closeSettings]);

  const selectPage = useCallback(
    (next: PageId) => {
      pushSettingsHistory(next, false);
      setAgent(null);
      // Opening a subsection from the list pushes it in over the list, like the phone's own pages. A wide screen has
      // no push to play, so nothing would end it.
      if (narrow && browsing) setMotion("push");
      setPage(next);
      setBrowsing(false);
    },
    [narrow, browsing],
  );

  const selectAgent = (next: Harness) => {
    pushSettingsHistory("harnesses", false, next);
    setAgent(next);
  };

  const browsePages = useCallback(() => {
    const current = readSettingsHistory();
    // The back button pops the subsection off; a back gesture (popstate) is not animated here.
    if (!agent) setMotion("pop");
    if (current && current.depth > 1) {
      try {
        window.history.back();
        return;
      } catch {
        // Fall back to direct state update.
      }
    }
    if (agent) setAgent(null);
    else setBrowsing(true);
  }, [agent]);

  useEffect(() => {
    const onPopState = () => {
      const entry = readSettingsHistory();
      if (entry) {
        setPage(entry.page);
        setAgent(entry.agent);
        setBrowsing(entry.browsing);
        setOpen(true);
      } else {
        setOpen(false);
        setMotion(null);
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
          id: "settings.updates",
          title: "Manage updates",
          group: "General",
          run: () => openSettings("updates", false),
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

  if (!open) return null;

  return (
    <LazyBoundary fallback={null}>
      <SettingsDialogModal
        open={open}
        page={page}
        agent={agent}
        onSelectAgent={selectAgent}
        browsing={browsing}
        motion={motion}
        onMotionEnd={() => setMotion(null)}
        onOpenChange={(next) => {
          if (next) openSettings(page, true);
          else closeSettings();
        }}
        onSelectPage={selectPage}
        onBrowse={browsePages}
        onClose={closeSettings}
      />
    </LazyBoundary>
  );
}
