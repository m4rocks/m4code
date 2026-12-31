import { ExternalLink, Gauge, LogIn, TrendingDown, TrendingUp } from "lucide-react";
import { memo, useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { toast } from "sonner";

import { HarnessLogo } from "@/components/HarnessLogo";
import type { HarnessTerminalAction } from "@/components/HarnessTerminalDialog";
import { meterAlarm, MeterBar, meterTone, MeterTrack } from "@/components/MeterBar";
import { RefreshButton } from "@/components/RefreshButton";
import { formatDuration, formatResetIn } from "@/context/format.logic";
import { shownUsageWindows, tightestRoom, usagePools, windowElapsedShare, windowFraction, windowPace, windowPaceMark } from "@/context/usage.logic";
import { useNow } from "@/hooks/useNow";
import { messageOf } from "@/lib/errors";
import { harnessColorClass, harnessLabel } from "@/lib/harness";
import { cn } from "@/lib/utils";
import { usePlatform } from "@/platform/usePlatform";
import type { Harness } from "@/protocol/Harness";
import type { Pace } from "@/protocol/Pace";
import type { UsageWindow } from "@/protocol/UsageWindow";
import { api } from "@/runtime/api";
import { useAppStore, type EnvironmentState } from "@/runtime/store";
import { HarnessTerminal } from "@/settings/harness/HarnessAction";
import { refreshHarnesses } from "@/settings/harness/harnessApi";
import { DeviceScopeSelect } from "@/settings/rows";
import { settingChoice } from "@/settings/settings.logic";
import { Button } from "@/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/ui/popover";

import { FoldRow } from "./FoldRow";
import { wakeTimeLabel } from "./sessionList.logic";

/**
 * Usage limits at the foot of the sessions sidebar: a line for each agent with a reading, or signed out. It shows the
 * window that will stop the agent first. Agents with nothing to say yet, or only a link to their provider's dashboard,
 * fold behind one line; a phone's sheet, opened to read them, lists every one.
 * Pointing at a line, or pressing it, shows every window, the pace and the resets beside it.
 */

/** After this long a reading is shown dim: the reset time stays true, but the share may have moved. */
const STALE_AFTER_MS = 15 * 60_000;

/** Agents without live readings link to the provider instead. */
const DASHBOARDS: Partial<Record<Harness, string>> = {
  claude: "https://claude.ai/settings/usage",
  opencode: "https://opencode.ai/console",
  vibe: "https://admin.mistral.ai/subscription",
  antigravity: "https://antigravity.google.com/remote?settingsOpen=true&settingsScreen=Models",
};

/** Agents whose limits come with a plan the account may not have: without a reading they show their link only. */
const PLAN_ONLY = new Set<Harness>(["opencode", "vibe"]);

/**
 * The marks a row's label column shows: the harness's own, or, for a model group of a split reading, the providers
 * the group runs (Antigravity's "Claude and GPT models" shows both), as the old footer drew them.
 */
function marksFor(harness: Harness, pool: string | null): Harness[] {
  if (pool !== null && /claude/i.test(pool)) return /gpt/i.test(pool) ? ["claude", "codex"] : ["claude"];
  return [harness];
}

/** `2h 15m`, `3d 4h`, `45m`: the countdown inside a bar, in the old app's two largest units. */
function countdown(resetsAt: number | null, now: number): string | null {
  const period = formatResetIn(resetsAt, now);
  if (period === null) return null;
  return period.replace(" ", "");
}

function PaceSummary({ pace }: { pace: Exclude<Pace, { kind: "unknown" }> }) {
  if (pace.kind === "ahead") {
    return (
      <span className="inline-flex items-center gap-1 text-warning">
        <TrendingUp aria-hidden className="size-3.5 shrink-0" />
        <span>Ahead (+{Math.round(pace.points)}%)</span>
      </span>
    );
  }
  if (pace.kind === "behind") {
    return (
      <span className="inline-flex items-center gap-1 text-success">
        <TrendingDown aria-hidden className="size-3.5 shrink-0" />
        <span>Under (-{Math.round(pace.points)}%)</span>
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 text-muted-foreground">
      <Gauge aria-hidden className="size-3.5 shrink-0" />
      <span>On pace</span>
    </span>
  );
}

function updatedLabel(checkedAt: number, now: number): string {
  const age = Math.max(0, now - checkedAt);
  return age < 60_000 ? "just now" : `${formatDuration(age)} ago`;
}

/** What the details say about one window. */
function WindowDetails({ label, window, left, now }: { label: string; window: UsageWindow; left: boolean; now: number }) {
  if (window.usedPct === null) {
    return (
      <div className="flex justify-between text-muted-foreground">
        <span>{label}</span>
        <span>No reading yet</span>
      </div>
    );
  }
  const used = windowFraction(window.usedPct);
  const usedPct = Math.round(used * 100);
  // A window that has never been used reports a reset at 0 rather than none: it has nothing to count down to.
  const resetsAt = window.resetsAt || null;
  const resetIn = formatResetIn(resetsAt, now);
  const windowPacing = windowPace(window, now);
  const elapsed = windowElapsedShare(window, now);
  return (
    <div className="flex flex-col gap-1">
      <MeterBar
        fraction={left ? 1 - used : used}
        severity={used}
        value={`${label}: ${left ? `${100 - usedPct}% left` : `${usedPct}% used`}`}
        tone="bg-muted-foreground"
        dimmed={now - window.checkedAt > STALE_AFTER_MS}
        mark={windowPaceMark(window, now, left)}
        className="flex-none"
      />
      <div className="flex items-center justify-between gap-2 whitespace-nowrap text-muted-foreground tabular-nums">
        {windowPacing.kind === "unknown" ? <span /> : (
          <span title={elapsed === null ? undefined : `Even pace: ${Math.round((left ? 1 - elapsed : elapsed) * 100)}% ${left ? "left" : "used"} by now`}>
            <PaceSummary pace={windowPacing} />
          </span>
        )}
        {resetsAt === null || resetIn === null ? null : (
          <span>{resetIn === "now" ? "Resets now" : `Resets ${wakeTimeLabel(resetsAt, now)}, in ${resetIn}`}</span>
        )}
      </div>
    </div>
  );
}

/** Whose limits are shown, and a line for every enabled agent that has any or needs a sign-in. */
function useUsageSource() {
  const environments = useAppStore((state) => state.environments);
  const primary = useAppStore((state) => state.primaryHostId);
  const picked = useAppStore((state) => state.usageHostId);
  const devices = useMemo(() => Object.values(environments).filter((env) => env.status === "open"), [environments]);
  const source = useMemo(
    () => devices.find((env) => env.id === picked) ?? devices.find((env) => env.id === primary) ?? devices[0],
    [devices, picked, primary],
  );
  const settings = useAppStore((state) =>
    source === undefined ? state.settings : (state.environments[source.id]?.settings ?? state.settings),
  );
  const raw = useAppStore((state) => source?.usage ?? state.usage);
  const windows = useMemo(() => shownUsageWindows(raw, settings), [raw, settings]);
  const harnesses = useAppStore((state) => source?.harnesses ?? state.harnesses);

  const rows = useMemo(
    () =>
      harnesses
        .filter((info) => info.enabled)
        .map((info) => ({
          harness: info.harness,
          name: harnessLabel(info.harness, info),
          signedOut: info.signedOut === true,
          bars: info.capabilities.includes("usage") && (!PLAN_ONLY.has(info.harness) || windows.some((window) => window.harness === info.harness)),
          dashboard: DASHBOARDS[info.harness] ?? null,
        }))
        .filter((row) => row.signedOut || row.bars || row.dashboard !== null)
        // Bars stay together, with the lines that stand in for one under them.
        .sort((a, b) => Number(b.bars || b.signedOut) - Number(a.bars || a.signedOut)),
    [harnesses, windows],
  );

  return useMemo(
    () => ({ devices, source, windows, rows, empty: rows.length === 0 && devices.length < 2 }),
    [devices, source, windows, rows],
  );
}

type UsageSource = ReturnType<typeof useUsageSource>;

function UsageDevicePicker({ devices, source }: { devices: EnvironmentState[]; source: EnvironmentState | undefined }) {
  if (source === undefined || devices.length < 2) return null;
  return (
    <DeviceScopeSelect envs={devices} hostId={source.id} onPickHost={(usageHostId) => useAppStore.setState({ usageHostId })}
      ariaLabel="Usage device" className="w-full" />
  );
}

/** A name short enough to sit beside a bar in the sidebar. */
const SHORT_NAME: Record<Harness, string> = {
  claude: "Claude",
  codex: "Codex",
  opencode: "OpenCode",
  antigravity: "Antigravity",
  vibe: "Mistral",
};

/** The one shape every line has: the agent's mark, its name, what stands for its usage, and what ends the line. */
function UsageLine({ harness, end, children, className, ...props }: ComponentProps<"button"> & { harness: Harness; end: ReactNode }) {
  return (
    <button
      type="button"
      data-touch="off"
      className={cn(
        "flex h-6 w-full min-w-0 items-center gap-2 rounded-md px-2.5 text-left text-2sm text-muted-foreground outline-none transition-colors hover:bg-row-hover focus-visible:ring-1 focus-visible:ring-ring data-[state=open]:bg-row-hover max-md:h-11 max-md:text-sm",
        className,
      )}
      {...props}
    >
      <HarnessLogo harness={harness} className={cn("size-3.5", harnessColorClass(harness))} />
      <span className="w-[72px] shrink-0 truncate max-md:w-20">{SHORT_NAME[harness]}</span>
      <span className="flex min-w-0 flex-1 items-center">{children}</span>
      <span className="flex min-w-8 shrink-0 justify-end tabular-nums">{end}</span>
    </button>
  );
}

function DashboardLine({ harness, url }: { harness: Harness; url: string }) {
  const platform = usePlatform();
  return (
    <UsageLine
      harness={harness}
      aria-label={`${harnessLabel(harness)} usage dashboard`}
      onClick={() => void platform?.openExternal(url)}
      className="hover:text-foreground"
      end={<ExternalLink aria-hidden className="size-3" />}
    >
      <span className="truncate">Dashboard</span>
    </UsageLine>
  );
}

/** An agent whose CLI is signed out: the line its meter would be, warning coloured, ending in the way to sign in. */
function SignedOutLine({ harness, name, onSignIn }: { harness: Harness; name: string; onSignIn: () => void }) {
  return (
    <UsageLine
      harness={harness}
      aria-label={`${name} signed out: sign in`}
      onClick={onSignIn}
      className="text-warning"
      end={<LogIn aria-hidden className="size-3" />}
    >
      <span className="truncate">Signed out</span>
    </UsageLine>
  );
}

/** How long the pointer rests on a line before its details show, and may be away from both before they go. */
const HOVER_OPEN_MS = 150;
const HOVER_CLOSE_MS = 200;

/**
 * Which agent's details show: one at a time, for the line the pointer is over or was last pressed. They go when the
 * pointer leaves the line and them, unless something in them was used (the device, refresh) or a key opened them. A
 * finger only presses: once to open them, again to close them.
 */
function useUsageDetails() {
  const [open, setOpen] = useState<Harness | null>(null);
  const held = useRef(false);
  const pointing = useRef(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  const show = (next: Harness | null) => {
    held.current = false;
    setOpen(next);
  };
  const soon = (next: Harness | null) => (event: { pointerType: string }) => {
    if (event.pointerType !== "mouse") return;
    pointing.current = next !== null;
    window.clearTimeout(timer.current);
    if (held.current && next === null) return;
    timer.current = window.setTimeout(() => show(next), next === null ? HOVER_CLOSE_MS : HOVER_OPEN_MS);
  };
  // Merely pointing at a line must not take the keyboard from the message being typed.
  const keepFocus = (event: Event) => {
    if (!held.current) event.preventDefault();
  };
  return (harness: Harness) => ({
    open: open === harness,
    // Another line's details closing must not take these with them.
    onOpenChange: (next: boolean) => setOpen((current) => (next ? harness : current === harness ? null : current)),
    trigger: {
      onPointerEnter: soon(harness),
      onPointerLeave: soon(null),
      onClick: (event: { preventDefault: () => void; detail: number }) => {
        window.clearTimeout(timer.current);
        // Pressing a line whose details already show keeps them, rather than closing what was just pointed at.
        if (open === harness && !held.current) event.preventDefault();
        held.current = event.detail === 0 || !pointing.current;
      },
    },
    content: {
      // Over the details, the way to them from their line no longer counts as leaving.
      onPointerEnter: () => window.clearTimeout(timer.current),
      onPointerLeave: soon(null),
      onPointerDownCapture: () => {
        held.current = true;
      },
      onOpenAutoFocus: keepFocus,
      onCloseAutoFocus: keepFocus,
    },
  });
}

interface AgentLineProps {
  harness: Harness;
  dashboard: string | null;
  usage: UsageSource;
  popover: ReturnType<ReturnType<typeof useUsageDetails>>;
  left: boolean;
  now: number;
}

/** One agent: the window that will stop it first, and when that one is back once it is spent. */
const AgentLine = memo(function AgentLine({ harness, dashboard, usage, popover, left, now }: AgentLineProps) {
  const { devices, source, windows } = usage;
  const platform = usePlatform();
  const own = windows.filter((window) => window.harness === harness);
  const room = tightestRoom(own, harness, now);
  const pools = usagePools(own);
  const checkedAt = own.length === 0 ? null : Math.min(...own.map((window) => window.checkedAt));
  const alarm = meterAlarm(room === null ? null : room.used / 100);
  const shown = room === null ? null : left ? 100 - room.used : room.used;
  const label = shown === null ? "no reading yet" : `${shown}% ${left ? "left" : "used"}`;

  const refresh = async () => {
    try {
      // Forced: the button is the reader asking for a reading now, not waiting for the poll to go stale.
      const next = await api.usageWindows(true, source?.id);
      const store = useAppStore.getState();
      if (source && store.environments[source.id]) {
        store.applyEnvironmentEvent(source.id, { type: "usage", windows: next });
      } else if (!source && !store.primaryHostId) {
        useAppStore.setState({ usage: next });
      }
    } catch (cause) {
      toast.error("Could not read the usage limits", { description: messageOf(cause) });
    }
  };

  return (
    <Popover open={popover.open} onOpenChange={popover.onOpenChange}>
      <PopoverTrigger asChild>
        <UsageLine
          harness={harness}
          aria-label={`${harnessLabel(harness)} usage: ${label}`}
          {...popover.trigger}
          end={
            <span className={alarm === null ? undefined : "text-foreground"}>
              {room === null || shown === null ? "—" : room.used >= 100 && room.resetsAt !== null ? `back in ${countdown(room.resetsAt, now)}` : `${shown}%`}
            </span>
          }
        >
          {/* The tick is where even spending would be by now: a fill past it runs out before the reset. */}
          <MeterTrack
            share={shown ?? 0}
            tone={meterTone(room === null ? null : room.used / 100, "bg-muted-foreground")}
            mark={room === null ? null : windowPaceMark(room.window, now, left)}
          />
        </UsageLine>
      </PopoverTrigger>
      <PopoverContent side="right" align="end" aria-label={`${harnessLabel(harness)} usage`} className="flex w-80 flex-col gap-3 p-3 text-xs" {...popover.content}>
        <div className="flex items-center gap-2 text-2sm font-medium text-foreground">
          <HarnessLogo harness={harness} className={cn("size-3.5", harnessColorClass(harness))} />
          <span className="min-w-0 flex-1 truncate">{harnessLabel(harness)}</span>
          <RefreshButton label="Refresh usage limits" onRefresh={refresh} className="-my-1 -mr-1 size-6 [&_svg:not([class*='size-'])]:size-3.5" />
        </div>
        <UsageDevicePicker devices={devices} source={source} />
        {pools.length === 0 ? <p className="text-muted-foreground">No reading yet.</p> : null}
        {pools.map((pool) => (
          <div key={pool.key} className="flex flex-col gap-2.5">
            {pool.name === null ? null : (
              <div className="flex items-center gap-1.5 font-medium text-foreground">
                {marksFor(harness, pool.name).map((mark) => <HarnessLogo key={mark} harness={mark} className="size-3" />)}
                {pool.name}
              </div>
            )}
            {/* A window the agent does not report (Vibe has no 5-hour) gets no row, like the month. */}
            {pool.five === undefined ? null : <WindowDetails label="5-hour" window={pool.five} left={left} now={now} />}
            {pool.seven === undefined ? null : <WindowDetails label="7-day" window={pool.seven} left={left} now={now} />}
            {pool.month === undefined ? null : <WindowDetails label="Monthly" window={pool.month} left={left} now={now} />}
          </div>
        ))}
        {checkedAt === null && dashboard === null ? null : (
          <div className="flex items-center justify-between gap-2 text-subtle-foreground">
            {checkedAt === null ? <span /> : (
              <span>
                Updated {updatedLabel(checkedAt, now)}
                {now - checkedAt > STALE_AFTER_MS ? <span className="text-warning"> · stale</span> : null}
              </span>
            )}
            {dashboard === null ? null : (
              <button
                type="button"
                onClick={() => void platform?.openExternal(dashboard)}
                className="flex items-center gap-1 rounded-sm outline-none hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
              >
                Dashboard
                <ExternalLink aria-hidden className="size-3" />
              </button>
            )}
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}, (before, after) =>
  before.harness === after.harness && before.dashboard === after.dashboard && before.usage === after.usage
  && before.left === after.left && before.now === after.now && before.popover.open === after.popover.open);

/** A sign-in terminal to keep open, and the device it runs on, captured when its line was pressed. */
type SignInTerminal = { action: HarnessTerminalAction; hostId: string | null };

/**
 * The sign-in terminal a signed-out line opens, on the shown device. It stays mounted after its line clears, so the
 * result of a sign-in stays visible; finishing asks the host about its agents again, which clears the line.
 */
function SignInTerminalDialog({
  terminal,
  setTerminal,
}: {
  terminal: SignInTerminal | null;
  setTerminal: (next: SignInTerminal | null) => void;
}) {
  return (
    <HarnessTerminal
      action={terminal?.action ?? null}
      hostId={terminal?.hostId}
      onClose={() => setTerminal(null)}
      onFinished={() => {
        if (terminal === null) return;
        void refreshHarnesses(terminal.hostId).catch((cause: unknown) =>
          toast.error("Could not refresh the agents", { description: messageOf(cause) }),
        );
      }}
      onNextAction={(action) => setTerminal(terminal === null ? null : { ...terminal, action })}
    />
  );
}

/** A phone's way to the limits: one button, coloured once an agent runs short or needs a sign-in, over a sheet with the same lines. */
export function UsageButton() {
  const { windows, rows, empty } = useUsageSource();
  const now = useNow();
  const [terminal, setTerminal] = useState<SignInTerminal | null>(null);
  // The terminal sits outside the popover: the sheet closing must not unmount a sign-in in progress.
  if (empty) return terminal === null ? null : <SignInTerminalDialog terminal={terminal} setTerminal={setTerminal} />;
  const signedOut = rows.some((row) => row.signedOut);
  const alarm = meterAlarm(Math.max(0, ...rows.map((row) => tightestRoom(windows, row.harness, now)?.used ?? 0)) / 100);
  return (
    <>
      <Popover>
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={signedOut ? "Usage limits, an agent is signed out" : alarm === null ? "Usage limits" : "Usage limits, running low"}
            title="Usage limits"
            className={signedOut ? "text-warning" : alarm === "high" ? "text-destructive" : alarm === "near" ? "text-warning" : "text-muted-foreground"}
          >
            <Gauge aria-hidden className="size-5" />
          </Button>
        </PopoverTrigger>
        <PopoverContent aria-label="Usage limits" className="p-0">
          <UsageFooter className="mx-1.5" full onSignIn={setTerminal} />
        </PopoverContent>
      </Popover>
      <SignInTerminalDialog terminal={terminal} setTerminal={setTerminal} />
    </>
  );
}

export function UsageFooter({ className, full = false, onSignIn }: {
  className?: string;
  /** Every agent has its line, with none folded away. */
  full?: boolean;
  onSignIn?: (terminal: SignInTerminal) => void;
}) {
  const usage = useUsageSource();
  const settings = useAppStore((state) => state.settings);
  const left = settingChoice(settings, "usage_display", ["used", "left"] as const, "used") === "left";
  const now = useNow();
  const details = useUsageDetails();
  const [terminal, setTerminal] = useState<SignInTerminal | null>(null);
  const [unfolded, setUnfolded] = useState(false);
  // A phone's button owns the terminal, outside its popover; here the footer keeps it beside its lines.
  const signIn: (terminal: SignInTerminal) => void = onSignIn ?? setTerminal;
  // An open terminal outlives its line: a finished sign-in clears the line, and the footer with it.
  if (usage.empty) return terminal === null ? null : <SignInTerminalDialog terminal={terminal} setTerminal={setTerminal} />;

  const quiet = usage.rows.filter((row) => !row.signedOut && tightestRoom(usage.windows, row.harness, now) === null);
  // A fold over a single line would take the room of the line itself.
  const folded = full || quiet.length < 2 ? [] : quiet;
  const kept = usage.rows.filter((row) => !folded.includes(row));
  const lines = (rows: typeof usage.rows) =>
    rows.map((row) =>
      row.signedOut ? (
        <SignedOutLine
          key={row.harness}
          harness={row.harness}
          name={row.name}
          onSignIn={() =>
            signIn({ action: { harness: row.harness, name: row.name, kind: "signIn" }, hostId: usage.source?.id ?? null })
          }
        />
      ) : row.bars ? (
        <AgentLine key={row.harness} harness={row.harness} dashboard={row.dashboard} usage={usage} popover={details(row.harness)} left={left} now={now} />
      ) : row.dashboard === null ? null : (
        <DashboardLine key={row.harness} harness={row.harness} url={row.dashboard} />
      ),
    );

  return (
    <>
      <footer aria-label="Usage" className={cn("mx-2 mb-2 flex shrink-0 flex-col pt-2", className)}>
        {/* The details hold the device picker; with no line to open them, it stands here. */}
        {kept.some((row) => row.bars && !row.signedOut) ? null : <UsageDevicePicker devices={usage.devices} source={usage.source} />}
        {usage.rows.length === 0 ? <p className="px-2.5 py-1 text-xs text-muted-foreground">No usage available on this device.</p> : null}
        {lines(kept)}
        {folded.length === 0 ? null : (
          <>
            <FoldRow label={kept.length === 0 ? "Usage" : "More agents"} count={folded.length} expanded={unfolded} onToggle={() => setUnfolded(!unfolded)} className="h-6" />
            {unfolded ? lines(folded) : null}
          </>
        )}
      </footer>
      <SignInTerminalDialog terminal={terminal} setTerminal={setTerminal} />
    </>
  );
}
