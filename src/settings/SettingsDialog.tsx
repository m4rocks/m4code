import { useCallback, useEffect, useRef, useState } from "react";

import { LazyBoundary } from "@/components/LazyBoundary";
import { lazyPart } from "@/lib/lazyPart";
import { pushHistoryEntry } from "@/lib/backEntries";
import { registerCommands } from "@/shell/commands/registry";
import { ignoreNextNavPop, setSettingsHistoryActive } from "@/shell/useMobileNavigation";

import { useUpdateChecks } from "./updates";

const SettingsDialogModal = lazyPart(() => import("./SettingsDialogBody").then((m) => m.SettingsDialogModal));

export type PageId = "general" | "sessions" | "harnesses" | "projects" | "skills" | "notifications" | "devices" | "updates" | "about";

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
  const ignoringPopsRef = useRef(0);

  useEffect(() => {
    setSettingsHistoryActive(open);
    return () => setSettingsHistoryActive(false);
  }, [open]);

  const openSettings = useCallback((nextPage: PageId, nextBrowsing: boolean) => {
    pushSettingsHistory(nextPage, nextBrowsing);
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
      pushSettingsHistory(next, false);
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
        reviewNumber={reviewNumber}
        page={page}
        browsing={browsing}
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
