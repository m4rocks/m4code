import { useCallback, useEffect, useRef, useState } from "react";

import { LazyBoundary } from "@/components/LazyBoundary";
import { useNarrow } from "@/hooks/useMediaQuery";
import { lazyWarm } from "@/lib/warm";
import { pushHistoryEntry } from "@/lib/backEntries";
import { registerCommands } from "@/shell/commands/registry";
import { listenForOpenedNotices } from "@/shell/launchIntent";
import { ignoreNextNavPop, setSettingsHistoryActive } from "@/shell/useMobileNavigation";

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
        depth: typeof entry.depth === "number" && entry.depth >= 1 ? entry.depth : 1,
      };
    }
  } catch {
    // Restricted history environment.
  }
  return null;
}

/** Adds a step to the browser's history, so its back button walks the pages; `depth` is how many are Settings' own. */
function pushSettingsHistory(page: PageId, browsing: boolean): void {
  pushHistoryEntry({ m4codeSettings: { page, browsing, depth: (readSettingsHistory()?.depth ?? 0) + 1 } });
}

export function SettingsDialog() {
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState<PageId>("general");
  const [browsing, setBrowsing] = useState(true);
  const [motion, setMotion] = useState<PageMotion>(null);
  const narrow = useNarrow();
  const ignoringPopsRef = useRef(0);

  useEffect(() => {
    setSettingsHistoryActive(open);
    return () => setSettingsHistoryActive(false);
  }, [open]);

  const openSettings = useCallback((nextPage: PageId, nextBrowsing: boolean) => {
    pushSettingsHistory(nextPage, nextBrowsing);
    setPage(nextPage);
    setBrowsing(nextBrowsing);
    setMotion(null);
    setOpen(true);
  }, []);

  useUpdateChecks();

  const closeSettings = useCallback(() => {
    setOpen(false);
    setMotion(null);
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

  // The session a notice opens would come up behind the dialog. A phone's own page history cannot take both moves at once.
  useEffect(() => (narrow ? undefined : listenForOpenedNotices(closeSettings)), [narrow, closeSettings]);

  const selectPage = useCallback(
    (next: PageId) => {
      const current = readSettingsHistory();
      if (!current || current.page !== next || current.browsing) {
        pushSettingsHistory(next, false);
      }
      // Opening a subsection from the list pushes it in over the list, like the phone's own pages. A wide screen has
      // no push to play, so nothing would end it.
      if (narrow && browsing) setMotion("push");
      setPage(next);
      setBrowsing(false);
    },
    [narrow, browsing],
  );

  const browsePages = useCallback(() => {
    const current = readSettingsHistory();
    // The back button pops the subsection off; a back gesture (popstate) is not animated here.
    setMotion("pop");
    if (current && current.depth > 1) {
      try {
        window.history.back();
        return;
      } catch {
        // Fall back to direct state update.
      }
    }
    pushSettingsHistory(page, true);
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
