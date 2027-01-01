import { QueryClientProvider } from "@tanstack/react-query";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import { ChatView } from "@/chat/ChatView";
import { useFind } from "@/chat/find/useFind";
import { LazyBoundary } from "@/components/LazyBoundary";
import { ContextPanel } from "@/context/ContextPanel";
import { Home } from "@/home/Home";
import { useNarrow, useWindowMinWidth } from "@/hooks/useMediaQuery";
import { useVisualViewport } from "@/hooks/useVisualViewport";
import { BackStepsEnabled, useBackCloses } from "@/lib/backEntries";
import { lazyPart } from "@/lib/lazyPart";
import { cn } from "@/lib/utils";
import { lazyWarm, warmParts } from "@/lib/warm";
import { currentRuntime, firstHelloMs } from "@/runtime/boot";
import { queryClient } from "@/runtime/queryClient";
import { useContinuationChoice } from "@/runtime/relay";
import { useSelection } from "@/runtime/selection";
import { useAppStore } from "@/runtime/store";
import { TooltipProvider } from "@/ui/tooltip";
// The side effects are the registrations: these commands answer to the keyboard whether or not the pane they belong
// to happens to be in the tree.
import "@/chat/find/commands";
import "@/composer/modelPicker";
import "@/editor/editorCommands";
import { useEditor } from "@/editor/editorStore";
import { setListCovers } from "@/sessions/followClosed";
import "@/sessions/sessionCommands";
import { SessionRail } from "@/sessions/SessionRail";
import { SessionsPanel } from "@/sessions/SessionsPanel";
import { SettingsDialog } from "@/settings/SettingsDialog";
import { AccessConflictToasts } from "@/settings/devices/AccessConflictNotice";
import { chooseTheme } from "@/settings/writer";
import { allTabs, hideTerminals, toggleTerminal, useTerminalOpen, useTerminals } from "@/terminal/tabs.logic";
import { Drawer, DrawerContent } from "@/ui/drawer";

import { APP_SHORTCUTS, installKeybindings } from "./commands/keybindings";
import { registerCommands } from "./commands/registry";
import { offerInstall } from "./installHint";
import { applyLaunchIntent, launchIntent, listenForOpenedNotices } from "./launchIntent";
import { CHAT_MIN_WIDTH, RAIL_WIDTH, loadWidth, splitMinWidth, useColumnWidths, useShellLayout } from "./layout";
import { PaneLayout } from "./PaneLayout";
import { RightOverlay } from "./RightOverlay";
import { SplitPaneRoot } from "./SplitPane";
import { TopBar, WindowButtons } from "./TopBar";
import { useMobileNavigation, type MobilePage } from "./useMobileNavigation";
import { warmAfterFirstAnswer } from "./warmAfterFirstAnswer";

const TerminalPane = lazyWarm(() => import("@/terminal/TerminalPane").then((m) => m.TerminalPane));
const ContinueDialog = lazyPart(() => import("@/composer/ContinueDialog").then((m) => m.ContinueDialog));
// Loaded after the first paint rather than before it: it is not on screen when the app opens, and its open state lives
// here, so a shortcut pressed before it arrives still opens it. (Settings stays: its commands register as it mounts.)
const CommandPalette = lazyPart(() => import("./commands/CommandPalette").then((m) => m.CommandPalette));

/**
 * The window: top bar, connection state, the desktop panes, the palette, and on mobile a two-page flow (`sessions` →
 * `thread`) that keeps the conversation mounted underneath so drafts survive navigation.
 *
 * Both the right context column and the universal splitscreen pane (editor, GitHub, subagents, future side chats)
 * dock beside the conversation while it keeps its minimum width; past that they open over it instead
 * (`RightOverlay`). On a phone the context column is a bottom sheet, and the terminal takes the conversation's place.
 */
export function Shell() {
  const narrow = useNarrow();
  const keyboardOpen = useVisualViewport(narrow);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const split = useShellLayout((state) => state.split);
  const threadId = useSelection((state) => state.threadId);
  const hasContinuation = useContinuationChoice((s) => s.choice !== null);

  // A phone opens on the session list (which is also why it restores no session behind it, `tryRestoreSelection`).
  // Only a launch that names where to go skips it: a tapped notice opens its session, and the "New session" shortcut or a share lands on the new box.
  const [mobilePage, setMobilePage] = useState<MobilePage>(() => (launchIntent === null ? "sessions" : "thread"));
  // The conversation page mounts when it is first shown; after that it stays mounted under the list to keep drafts.
  const [threadMounted, setThreadMounted] = useState(!narrow || mobilePage === "thread");
  if (!threadMounted && (!narrow || mobilePage === "thread")) setThreadMounted(true);
  useEffect(() => {
    if (!narrow || threadMounted) return;
    let idleId: number | undefined;
    let timer: number | undefined;
    let cancelled = false;
    const mount = () => {
      if (!cancelled) setThreadMounted(true);
    };
    const raf = requestAnimationFrame(() => {
      if (typeof requestIdleCallback === "function") idleId = requestIdleCallback(mount, { timeout: 500 });
      else timer = window.setTimeout(mount, 0);
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
      if (idleId !== undefined) cancelIdleCallback(idleId);
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [narrow, threadMounted]);
  const narrowRef = useRef(narrow);
  useEffect(() => {
    narrowRef.current = narrow;
  }, [narrow]);
  useEffect(() => applyLaunchIntent(), []);
  useEffect(() => offerInstall(), []);
  useEffect(
    () =>
      warmAfterFirstAnswer(useAppStore, () => {
        void warmParts(firstHelloMs());
      }),
    [],
  );
  useEffect(() => {
    // When any host updates settings (including synced skills), keep React Query caches in step.
    let previous = useAppStore.getState().environments;
    return useAppStore.subscribe((state) => {
      if (state.environments !== previous) {
        const settingsChanged = Object.keys(state.environments).some(
          (id) => state.environments[id]?.settings !== previous[id]?.settings,
        );
        previous = state.environments;
        if (settingsChanged) {
          void queryClient.invalidateQueries({ queryKey: ["skills", "list"] });
        }
      }
    });
  }, []);
  useEffect(
    () =>
      listenForOpenedNotices((id, hostId) => {
        // The notice names the host that owns the session: route to it even before that host's list arrives.
        // `select` overrides this with the listed owner once the thread is known.
        if (hostId !== null) useAppStore.getState().setActiveSessionHost(hostId);
        useSelection.getState().select(id, true);
        if (narrowRef.current) setMobilePage("thread");
      }),
    [],
  );

  // Whether each pane fits beside the conversation right now; a pane that does not opens over it.
  // Checking thresholds instead of pixel width avoids re-rendering the entire shell on every resize frame.
  const leftOpen = useShellLayout((state) => state.leftOpen);
  const splitRail = useShellLayout((state) => state.splitRail);
  // The pane mounts once this session's terminal opens or any session holds a shell, and stays: it keeps every
  // session's shells.
  const terminalOpen = useTerminalOpen();
  const hasTerminalTabs = useTerminals((state) => allTabs(state).length > 0);
  // Dragging a side column changes the widths read just below; re-render then so the fit checks follow it.
  useColumnWidths();
  const splitMin = splitMinWidth(split);
  const leftFullWidth = !narrow && leftOpen ? loadWidth("left") : 0;
  const fitsFullUnderSplit = useWindowMinWidth(leftFullWidth + splitMin + CHAT_MIN_WIDTH);
  const fitsRailUnderSplit = useWindowMinWidth(RAIL_WIDTH + splitMin + CHAT_MIN_WIDTH);
  const splitPaneActive = split !== null;
  // A split pane folds the session list into the rail when keeping the full list would squeeze the conversation below
  // its minimum width.
  const windowRail = splitPaneActive && !narrow && leftOpen && !fitsFullUnderSplit && fitsRailUnderSplit;
  const railShown = splitPaneActive && !narrow && leftOpen && (windowRail || splitRail);
  const leftWidth = railShown ? RAIL_WIDTH : leftFullWidth;
  // The right column never coexists with `split`, so measure it against the left sidebar's unhidden width.
  const rightMinWidth = leftFullWidth + loadWidth("cards") + CHAT_MIN_WIDTH;
  const rightFits = useWindowMinWidth(rightMinWidth) && !narrow;
  const splitFits = useWindowMinWidth(leftWidth + splitMin + CHAT_MIN_WIDTH) && !narrow;
  const rightOpen = useShellLayout((state) => state.rightOpen);
  const rightShown = rightFits && rightOpen && split === null;
  // A review can open from the context sheet even on a phone, and so can a file: on narrow the pane renders the
  // read-only mobile viewer, so Monaco stays desktop-only inside EditorPane itself.
  const tabOpen = useEditor((state) => (state.tabs[state.active] ?? state.tabs[state.tabs.length - 1]) !== undefined);
  const splitActive = split !== null && !(narrow && split.kind === "editor" && !tabOpen);

  // Mount the terminal lazily on first open and keep it alive afterward so shells persist.
  const [terminalMounted, setTerminalMounted] = useState(terminalOpen || hasTerminalTabs);
  if ((terminalOpen || hasTerminalTabs) && !terminalMounted) setTerminalMounted(true);

  // Opened over the conversation only on request, so shrinking the window never drops the cards over the chat.
  const [overlayOpen, setOverlayOpen] = useState(false);
  // Once the column fits again it docks, and an overlay left open must not come back the next time it stops fitting.
  // Opening a split pane from the context overlay also dismisses the context overlay so closing the split returns to chat.
  const [fitsBefore, setFitsBefore] = useState(rightFits);
  if (fitsBefore !== rightFits) {
    setFitsBefore(rightFits);
    if (rightFits) setOverlayOpen(false);
  }
  // On a phone the sheet covers what its own rows lead to: the find bar, or another session.
  const findOpen = useFind((state) => state.open);
  useBackCloses(narrow && mobilePage === "thread" && findOpen, () => useFind.getState().close());
  const leadsTo = `${threadId ?? ""}:${findOpen}`;
  const [leadBefore, setLeadBefore] = useState(leadsTo);
  if (leadBefore !== leadsTo) {
    setLeadBefore(leadsTo);
    if (narrow) setOverlayOpen(false);
  }
  const [splitBefore, setSplitBefore] = useState(splitActive);
  if (splitBefore !== splitActive) {
    setSplitBefore(splitActive);
    if (splitActive) setOverlayOpen(false);
  }
  const rightFitsRef = useRef(rightFits);
  useEffect(() => {
    rightFitsRef.current = rightFits;
  }, [rightFits]);
  const toggleRight = () => {
    if (useShellLayout.getState().split !== null) {
      useShellLayout.getState().toggleRight();
      if (!rightFitsRef.current) setOverlayOpen(true);
      return;
    }
    if (rightFitsRef.current) useShellLayout.getState().toggleRight();
    else setOverlayOpen((open) => !open);
  };

  // Selecting a different thread (e.g. "Ask agent" from GitHub or a command) lands on the thread page on mobile.
  const prevThreadId = useRef(threadId);
  useEffect(() => {
    if (prevThreadId.current === threadId) return;
    prevThreadId.current = threadId;
    if (narrowRef.current && threadId !== null) setMobilePage("thread");
  }, [threadId]);

  const railShownRef = useRef(railShown);
  useEffect(() => {
    railShownRef.current = railShown;
  }, [railShown]);

  useEffect(() => installKeybindings(), []);

  useEffect(
    () =>
      registerCommands([
        {
          id: "palette.open",
          title: "Command palette",
          group: "General",
          shortcut: APP_SHORTCUTS.palette,
          run: () => setPaletteOpen(true),
        },
        {
          id: "sessions.toggle",
          title: "Toggle sessions",
          group: "View",
          shortcut: APP_SHORTCUTS.sessions,
          run: () => {
            if (narrowRef.current) setMobilePage((page) => (page === "sessions" ? "thread" : "sessions"));
            else if (railShownRef.current) useShellLayout.getState().closeSplitAndShowLeft();
            else useShellLayout.getState().toggleLeft();
          },
        },
        {
          id: "context.toggle",
          title: "Toggle context",
          group: "View",
          shortcut: APP_SHORTCUTS.context,
          run: toggleRight,
        },
        {
          id: "editor.toggle",
          title: "Toggle editor",
          group: "View",
          shortcut: APP_SHORTCUTS.editor,
          run: () => {
            if (!narrowRef.current) useShellLayout.getState().toggleSplit({ kind: "editor" });
          },
        },
        {
          id: "architecture.toggle",
          title: "Toggle architecture",
          group: "View",
          when: () => useSelection.getState().threadId !== null,
          run: () => useShellLayout.getState().toggleSplit({ kind: "architecture" }),
        },
        {
          id: "terminal.toggle",
          title: "Toggle terminal",
          group: "View",
          shortcut: APP_SHORTCUTS.terminal,
          run: toggleTerminal,
        },
        { id: "theme.dark", title: "Use the dark theme", group: "Appearance", run: () => chooseTheme("dark") },
        { id: "theme.light", title: "Use the light theme", group: "Appearance", run: () => chooseTheme("light") },
        {
          id: "theme.system",
          title: "Follow the system theme",
          group: "Appearance",
          run: () => chooseTheme("system"),
        },
        {
          id: "connection.reconnect",
          title: "Reconnect to the host",
          group: "Host",
          run: () => currentRuntime()?.reconnectAll(),
        },
      ]),
    [],
  );

  const hideThread = narrow && mobilePage !== "thread";
  const openMobileSession = useCallback(() => setMobilePage("thread"), []);

  useEffect(() => setListCovers(hideThread), [hideThread]);

  // The phone's page change, animated: opening a session pushes it over the list, and the back button pops it off. A
  // back gesture or the Android back key (`popstate`) is not animated here: the system animates its own gesture.
  const [pageMotion, setPageMotion] = useState<"push" | "pop" | null>(null);
  const [pageBefore, setPageBefore] = useState(mobilePage);
  if (pageBefore !== mobilePage) {
    setPageBefore(mobilePage);
    if (narrow && mobilePage === "thread") setPageMotion("push");
    else if (pageMotion === "push") setPageMotion(null);
  }
  const showSessionsPage = narrow && (mobilePage === "sessions" || pageMotion === "push");
  const splitOverlay = splitActive && !splitFits;
  const contextOverlay = !splitActive && !rightFits && overlayOpen;
  const contextSheet = narrow && !hideThread && contextOverlay;
  // What stands in for the conversation under the top bar on a phone, which then leads back to it.
  const mobilePane = !narrow || hideThread ? null : splitOverlay ? "split" : terminalOpen ? "terminal" : null;
  const closeOverlay = () => {
    if (splitOverlay) useShellLayout.getState().closeSplit();
    else if (narrow) hideTerminals();
    else setOverlayOpen(false);
  };
  const { goToSessions } = useMobileNavigation({
    narrow,
    mobilePage,
    setMobilePage,
    hasOverlay: mobilePane !== null,
    closeOverlay,
  });
  // A phone's terminal covers the conversation, so opening a session never lands on a shell left open earlier.
  useLayoutEffect(() => {
    if (narrow) hideTerminals();
  }, [narrow, mobilePage, threadId]);

  const splitNode = <SplitPaneRoot />;
  const terminalNode = terminalMounted ? (
    <LazyBoundary>
      <TerminalPane />
    </LazyBoundary>
  ) : null;
  const overlay =
    splitOverlay ? (
      <RightOverlay size="full" onClose={closeOverlay}>
        {splitNode}
      </RightOverlay>
    ) : contextOverlay && !narrow ? (
      <RightOverlay size="cards" onClose={closeOverlay}>
        <ContextPanel />
      </RightOverlay>
    ) : null;

  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider delayDuration={200}>
    <div
      className={cn(
        "flex h-full min-h-0 flex-col",
        narrow ? "fixed inset-x-0 top-0 bg-background" : "relative bg-sidebar",
      )}
      // The bottom inset is `[data-shell]` in theme.css: it gives way while the keyboard is up.
      data-shell=""
      data-keyboard={narrow && keyboardOpen ? "" : undefined}
      style={{
        // The visual viewport's height and pan arrive as CSS variables, updated without a render per keyboard frame.
        ...(narrow ? { height: "var(--vvh, 100dvh)", top: "var(--vv-top, 0px)" } : undefined),
        paddingTop: "env(safe-area-inset-top)",
        paddingLeft: "env(safe-area-inset-left)",
        paddingRight: "env(safe-area-inset-right)",
      }}
    >
      {/* Mounted once the conversation page is first shown, then kept mounted on mobile so drafts, scroll position and
          running terminals survive switching pages. It keeps its size under the sessions page rather than `display:
          none`: a panel group measured at zero defers its layout and later lays out from its default sizes, dropping
          the collapses made meanwhile, so the desktop sidebar came back beside the conversation. */}
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        {/* Covered by the opaque sessions page and made inert, never `visibility: hidden`: every control with
            `transition-all` (Button) animates visibility back in, so WebKit painted the top bar, the message actions
            and the composer chips blank for the first frames each time a session opened. */}
        {threadMounted ? (
          <div
            inert={hideThread}
            className={cn(
              // Its own stacking context, so a side panel left open over it (`RightOverlay`, z-30) stays under the
              // sessions page rather than over it.
              "isolate flex min-h-0 flex-1 flex-col",
              pageMotion !== null && "relative z-20 bg-background",
              pageMotion === "push" && "animate-[page-push-in_280ms_cubic-bezier(0.32,0.72,0,1)_both]",
              pageMotion === "pop" && "animate-[page-pop-out_240ms_cubic-bezier(0.32,0.72,0,1)_both]",
            )}
            onAnimationEnd={(event) => {
              if (event.target === event.currentTarget) setPageMotion(null);
            }}
          >
            <BackStepsEnabled value={!hideThread}>
              <PaneLayout
                top={
                  <TopBar
                    narrow={narrow}
                    windowButtons={!rightShown}
                    leftRail={railShown}
                    onOpenLeft={() => {
                      if (!narrow) {
                        if (railShown) useShellLayout.getState().closeSplitAndShowLeft();
                        else useShellLayout.getState().toggleLeft();
                        return;
                      }
                      setPageMotion("pop");
                      goToSessions();
                    }}
                    onOpenRight={toggleRight}
                    mobilePane={mobilePane}
                    onClosePane={closeOverlay}
                  />
                }
                rightTop={
                  <div data-drag-region className="flex min-h-[var(--panel-gap)] shrink-0 justify-end [&>div]:h-8"><WindowButtons /></div>
                }
                left={<SessionsPanel />}
                rail={railShown ? <SessionRail /> : null}
                main={threadId ? <ChatView key={threadId} threadId={threadId} /> : <Home />}
                right={rightFits ? <ContextPanel /> : null}
                split={splitFits ? splitNode : null}
                overlay={overlay}
                bottom={terminalNode}
              />
            </BackStepsEnabled>
          </div>
        ) : null}

        {showSessionsPage ? (
          <div
            inert={mobilePage !== "sessions"}
            className={cn(
              // The conversation's colour, not the desktop sidebar's, for the page and every row on it: iOS tints the
              // status bar from whatever lies at the top when it samples, which lagged a page behind, and the shell's
              // bottom inset below is this colour too.
              "absolute inset-0 z-10 flex min-h-0 flex-col bg-background [--sidebar:var(--background)]",
              pageMotion === "push" && "animate-[page-push-under_280ms_cubic-bezier(0.32,0.72,0,1)_both]",
              pageMotion === "pop" && "animate-[page-pop-under_240ms_cubic-bezier(0.32,0.72,0,1)_both]",
            )}
          >
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
              <SessionsPanel onOpenSession={openMobileSession} />
            </div>
          </div>
        ) : null}
      </div>

      {narrow ? (
        <Drawer open={contextSheet} onOpenChange={setOverlayOpen}>
          <DrawerContent title="Session actions" className="pb-2">
            <ContextPanel />
          </DrawerContent>
        </Drawer>
      ) : null}
      <LazyBoundary>
        <CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} />
      </LazyBoundary>
      {hasContinuation ? (
        <LazyBoundary onFail={() => useContinuationChoice.getState().choice?.resolve(null)}>
          <ContinueDialog />
        </LazyBoundary>
      ) : null}
      <SettingsDialog />
      <AccessConflictToasts />
    </div>
      </TooltipProvider>
    </QueryClientProvider>
  );
}
