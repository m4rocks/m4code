import { useMemo, useState } from "react";
import type { Observation } from "@/intelligence/report";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/ui/select";

const FEEDBACK = ["Helpful", "Too shallow", "Too verbose", "Missed the point"] as const;
const ADVICE: [string, string][] = [
  ["Too shallow", "try a higher effort or a stronger model"],
  ["Too verbose", "try a lower effort, or ask for brevity"],
  ["Missed the point", "give the agent more context, or try another model"],
];
type Stats = {
  key: string; n: number; failed: number; tokens: number[]; input: number; cached: number;
  durations: number[]; feedback: Record<string, number>; rated: number; trend?: number;
};

const candidate = (o: Observation) => [o.harness, o.model, o.effort].filter(Boolean).join(" · ");
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : undefined);
const pct = (x?: number) => (x === undefined || !Number.isFinite(x) ? "—" : `${Math.round(x * 100)}%`);
const count = new Intl.NumberFormat(undefined, { notation: "compact" });
const confidence = (n: number) => (n < 5 ? "low" : n < 20 ? "medium" : "high");
const helpful = (g: Stats) => g.feedback.Helpful / g.rated;

function summarize(key: string, rows: Observation[]): Stats {
  const sorted = [...rows].sort((a, b) => a.at - b.at);
  // Only turns that report both sides count, so missing readings never pass for zero.
  const tokens = sorted.flatMap((o) =>
    o.input === undefined || o.output === undefined ? [] : [o.input + o.output]);
  const half = Math.floor(tokens.length / 2);
  const older = mean(tokens.slice(0, half));
  const newer = mean(tokens.slice(half));
  const feedback = Object.fromEntries(FEEDBACK.map((f) => [f, rows.filter((o) => o.feedback === f).length]));
  const cache = rows.filter((o) => o.input !== undefined && o.cached !== undefined);
  return {
    key, n: rows.length, failed: rows.filter((o) => o.failed || o.rewound).length, tokens, feedback,
    rated: FEEDBACK.reduce((sum, f) => sum + feedback[f], 0),
    input: cache.reduce((sum, o) => sum + o.input!, 0),
    cached: cache.reduce((sum, o) => sum + o.cached!, 0),
    durations: rows.flatMap((o) => (o.durationMs === undefined ? [] : [o.durationMs])),
    trend: half >= 3 && older ? (newer! - older) / older : undefined,
  };
}

function metrics(g: Stats): [string, string][] {
  const tokens = mean(g.tokens);
  const seconds = mean(g.durations);
  return [
    ["Failed or rewound", pct(g.failed / g.n)],
    ["Tokens per turn", tokens === undefined ? "—" : `${count.format(tokens)} (n=${g.tokens.length})`],
    ["Token trend", g.trend === undefined ? "—" : `${g.trend > 0 ? "+" : "−"}${pct(Math.abs(g.trend))}`],
    ["Cached input", g.input ? pct(g.cached / g.input) : "—"],
    ["Time per turn", seconds === undefined ? "—" : `${(seconds / 1000).toFixed(1)} s`],
    ["Helpful", g.rated ? `${pct(helpful(g))} of ${g.rated}` : "—"],
  ];
}

function advise(groups: Stats[], compareCandidates: boolean): string[] {
  const rated = groups.filter((g) => g.rated >= 5);
  const tips = rated.flatMap((g) => ADVICE.filter(([f]) => g.feedback[f] / g.rated >= 0.3)
    .map(([f, fix]) => `${g.key}: ${pct(g.feedback[f] / g.rated)} of ${g.rated} ratings say “${f}”; ${fix}.`));
  if (!compareCandidates) return tips;
  const sized = rated.filter((g) => g.tokens.length >= 5);
  const base = sized.reduce<Stats | undefined>((best, g) => (!best || g.n > best.n ? g : best), undefined);
  for (const g of sized) {
    if (!base || g === base || helpful(g) < helpful(base) - 0.05 || mean(g.tokens)! >= mean(base.tokens)!) continue;
    tips.push(`${g.key} used ${pct(1 - mean(g.tokens)! / mean(base.tokens)!)} fewer tokens per turn than ${base.key} ` +
      `with a similar helpful rate (${pct(helpful(g))} vs ${pct(helpful(base))}). Estimated from observed turns.`);
  }
  return tips;
}

export function OutcomeSummary({ rows }: { rows: Observation[] }) {
  const [role, setRole] = useState("all");
  const [by, setBy] = useState<"role" | "candidate">("role");
  const roles = useMemo(() => [...new Set(rows.map((o) => o.role))].sort(), [rows]);
  const groups = useMemo(() => {
    const map = new Map<string, Observation[]>();
    for (const o of rows) {
      if (role !== "all" && o.role !== role) continue;
      const key = by === "role" ? o.role : candidate(o);
      map.set(key, [...(map.get(key) ?? []), o]);
    }
    return [...map].map(([key, rs]) => summarize(key, rs)).sort((a, b) => b.n - a.n);
  }, [rows, role, by]);
  // Savings are only fair between candidates doing the same kind of task.
  const tips = advise(groups, by === "candidate" && role !== "all");
  return (
    <section aria-label="Outcome summary" className="flex flex-col gap-3 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <Select value={role} onValueChange={setRole}>
          <SelectTrigger size="sm" aria-label="Task" className="min-w-36 bg-background hover:bg-row-hover"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All tasks</SelectItem>
            {roles.map((r) => <SelectItem key={r} value={r}>{r}</SelectItem>)}
          </SelectContent>
        </Select>
        <Select value={by} onValueChange={(v) => setBy(v as "role" | "candidate")}>
          <SelectTrigger size="sm" aria-label="Group by" className="min-w-36 bg-background hover:bg-row-hover"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="role">Group by task</SelectItem>
            <SelectItem value="candidate">Group by model and effort</SelectItem>
          </SelectContent>
        </Select>
      </div>
      {groups.length === 0 ? <p className="text-muted-foreground">No turns recorded yet.</p> : (
        <ul className="flex flex-col gap-2">
          {groups.map((g) => (
            <li key={g.key} className="rounded-lg border border-border bg-background/40 px-3.5 py-3">
              <div className="flex items-baseline justify-between gap-2">
                <span className="truncate font-medium" title={g.key}>{g.key}</span>
                <span className="shrink-0 text-xs text-muted-foreground">{g.n} {g.n === 1 ? "turn" : "turns"} · {confidence(g.n)} confidence</span>
              </div>
              <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 text-xs">
                {metrics(g).map(([label, value]) => (
                  <div key={label} className="flex justify-between gap-2">
                    <dt className="text-muted-foreground">{label}</dt><dd className="tabular-nums">{value}</dd>
                  </div>))}
              </dl>
            </li>))}
        </ul>)}
      {tips.length > 0 && (
        <div aria-live="polite">
          <h4 className="mb-1 font-medium">Suggestions</h4>
          <ul className="list-disc space-y-1 pl-5 text-xs">{tips.map((t) => <li key={t}>{t}</li>)}</ul>
          <p className="mt-1 text-xs text-muted-foreground">Suggestions never change your settings.</p>
        </div>)}
    </section>
  );
}
