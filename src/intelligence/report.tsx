import { renderToStaticMarkup } from "react-dom/server";

import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { Panel, PanelLabel } from "@/ui/panel";

export type Observation = {
  id: string;
  at: number;
  role: string;
  harness: string;
  model: string;
  effort: string;
  reason: string;
  input?: number;
  cached?: number;
  output?: number;
  failed?: boolean;
  /** The user rewound the conversation past this turn. */
  rewound?: boolean;
  feedback?: string;
  quota?: number;
  forecast?: number;
  durationMs?: number;
  kind?: string;
};

/** What the report can borrow from the running app, so the file looks like m4code. */
export type ReportTheme = { css: string; theme?: string; className?: string };

const JSON_ESC: Record<string, string> = { "<": "\\u003c", ">": "\\u003e", "&": "\\u0026", "\u2028": "\\u2028", "\u2029": "\\u2029" };
const safeJson = (value: unknown): string => JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, (c) => JSON_ESC[c] ?? c);
const escapeAttr = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
// The stylesheet goes inside <style>; only a closing tag could end it early.
const safeCss = (css: string) => css.replace(/<\/style/gi, "<\\/style");

/**
 * The summary cards. The page's script runs this same function again when a filter changes, so it must only use
 * globals: no imports and no helpers from this module.
 */
export function kpis(rows: Observation[]): [string, string, string][] {
  const ok = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
  const pct = (a: number, b: number) => (b > 0 ? ((a / b) * 100).toFixed(1) + "%" : "—");
  let fails = 0, rated = 0, input = 0, cached = 0, quota = 0, forecast = 0, fSum = 0, dSum = 0, dN = 0;
  const groups = new Set<string>();
  for (const r of rows) {
    groups.add([r.role, r.harness, r.model, r.effort].join("|"));
    if (r.failed || r.rewound) fails++;
    if (typeof r.feedback === "string" && r.feedback.trim()) rated++;
    if (ok(r.input) && ok(r.cached)) { input += r.input; cached += r.cached; }
    if (ok(r.quota)) quota++;
    if (ok(r.forecast)) { fSum += r.forecast; forecast++; }
    if (ok(r.durationMs)) { dSum += r.durationMs; dN++; }
  }
  return [
    ["Observations", String(rows.length), groups.size + (groups.size === 1 ? " configuration" : " configurations")],
    ["Failed or rewound", pct(fails, rows.length), fails + " of " + rows.length],
    ["Cached input", pct(cached, input), input > 0 ? cached.toLocaleString() + " of " + input.toLocaleString() + " tokens" : "No token data"],
    ["Usage readings", String(quota), quota ? "Measured after the turn" : "No usage data"],
    ["Forecast", forecast ? (fSum / forecast).toFixed(1) + " pts" : "—", forecast ? "Average of " + forecast : "No forecasts"],
    ["Rated", String(rated), dN ? "Average turn " + (dSum / dN / 1000).toFixed(1) + " s" : "No timings"],
  ];
}

type Group = { key: string; head: Observation; rows: Observation[] };

function groupRows(rows: Observation[]): Group[] {
  const map = new Map<string, Observation[]>();
  for (const r of rows) {
    const key = [r.role, r.harness, r.model, r.effort].join("|");
    map.set(key, [...(map.get(key) ?? []), r]);
  }
  return [...map].map(([key, rs]) => ({ key, head: rs[0]!, rows: rs }))
    .sort((a, b) => b.rows.length - a.rows.length || a.head.role.localeCompare(b.head.role));
}

function top(values: (string | undefined)[], limit = 2): string {
  const counts = new Map<string, number>();
  for (const v of values) if (v?.trim()) counts.set(v.trim(), (counts.get(v.trim()) ?? 0) + 1);
  const sorted = [...counts].sort((a, b) => b[1] - a[1]);
  if (!sorted.length) return "—";
  return sorted.slice(0, limit).map(([k, n]) => `${k} (${n})`).join(", ") + (sorted.length > limit ? ` +${sorted.length - limit}` : "");
}

function GroupRow({ group }: { group: Group }) {
  const { head, rows } = group;
  const n = rows.length;
  const failed = rows.filter((r) => r.failed || r.rewound).length;
  const cache = rows.filter((r) => r.input !== undefined && r.cached !== undefined);
  const input = cache.reduce((s, r) => s + r.input!, 0);
  const cached = cache.reduce((s, r) => s + r.cached!, 0);
  const paired = rows.filter((r) => r.quota !== undefined && r.forecast !== undefined);
  const error = paired.length ? paired.reduce((s, r) => s + Math.abs(r.quota! - r.forecast!), 0) / paired.length : null;
  // Per-turn averages count only the turns that reported the figure, so a missing reading never passes for zero.
  const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
  const tokens = avg(rows.flatMap((r) => (r.input === undefined || r.output === undefined ? [] : [r.input + r.output])));
  const usage = avg(rows.flatMap((r) => (r.quota === undefined ? [] : [r.quota])));
  const seconds = avg(rows.flatMap((r) => (r.durationMs === undefined ? [] : [r.durationMs / 1000])));
  const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
  const confidence = n >= 20 ? "High" : n >= 5 ? "Medium" : "Low";
  const advice = n < 5 ? "Collect more runs before deciding"
    : failed / n >= 0.25 ? "Look into the failures, or try another effort or model"
    : error !== null && error > 5 ? "Forecasts are off by more than 5 points"
    : failed === 0 ? "Reliable so far" : "Watch the failure rate and ratings";
  const cell = "px-3 py-2.5 align-top";
  return (
    <tr data-role={head.role} data-model={head.model} data-effort={head.effort} className="border-t border-border">
      <td className={`${cell} min-w-44`}>
        <div className="font-medium">{head.role}</div>
        <div className="text-xs text-muted-foreground">{[head.harness, head.model, head.effort].filter(Boolean).join(" · ")}</div>
      </td>
      <td className={`${cell} tabular-nums`}>{n}</td>
      <td className={cell}>
        <Badge variant={failed ? "destructive" : "secondary"}>{failed} · {Math.round((failed / n) * 100)}%</Badge>
      </td>
      <td className={`${cell} tabular-nums`}>{input ? `${Math.round((cached / input) * 100)}%` : "—"}</td>
      <td className={`${cell} tabular-nums`}>{tokens === null ? "—" : compact.format(tokens)}</td>
      <td className={`${cell} tabular-nums`}>{usage === null ? "—" : `${usage.toFixed(1)} pts`}</td>
      <td className={`${cell} tabular-nums`}>{seconds === null ? "—" : `${seconds.toFixed(1)} s`}</td>
      <td className={`${cell} tabular-nums`}>{error === null ? "—" : `±${error.toFixed(1)} pts`}</td>
      <td className={cell}>{top(rows.map((r) => r.feedback))}</td>
      <td className={cell}><Badge variant="outline">{confidence} · n={n}</Badge></td>
      <td className={cell}>{advice}</td>
    </tr>
  );
}

function Filter({ name, label, values }: { name: string; label: string; values: string[] }) {
  const chip = "aria-pressed:bg-secondary aria-pressed:text-secondary-foreground";
  return (
    <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={label}>
      <span className="w-14 text-xs text-muted-foreground">{label}</span>
      <Button size="xs" variant="ghost" className={chip} data-filter={name} data-value="" aria-pressed="true">All</Button>
      {values.map((v) => (
        <Button key={v} size="xs" variant="ghost" className={chip} data-filter={name} data-value={v} aria-pressed="false">{v}</Button>
      ))}
    </div>
  );
}

function ReportBody({ rows }: { rows: Observation[] }) {
  const groups = groupRows(rows);
  const values = (key: "role" | "model" | "effort") => [...new Set(rows.map((r) => r[key]).filter(Boolean))].sort();
  return (
    <main className="mx-auto flex max-w-6xl flex-col gap-3 p-4 text-sm text-foreground md:p-6">
      <header className="flex flex-wrap items-baseline justify-between gap-2">
        <h1 className="text-lg font-semibold">Intelligence report</h1>
        <p className="text-xs text-muted-foreground">m4code · {rows.length} routed turns · prompts and replies are not included</p>
      </header>
      <Panel className="gap-2 p-3">
        <Filter name="role" label="Task" values={values("role")} />
        <Filter name="model" label="Model" values={values("model")} />
        <Filter name="effort" label="Effort" values={values("effort")} />
      </Panel>
      <div className="grid grid-cols-2 gap-2 md:grid-cols-3 lg:grid-cols-6">
        {kpis(rows).map(([label, value, sub], i) => (
          <Panel key={label} className="gap-0.5 px-1 py-2" >
            <PanelLabel>{label}</PanelLabel>
            <div data-kpi={i} className="px-2.5 text-xl font-semibold tabular-nums">{value}</div>
            <div data-kpi-sub={i} className="px-2.5 text-xs text-muted-foreground">{sub}</div>
          </Panel>
        ))}
      </div>
      <Panel className="p-0">
        <div className="scroll-thumb overflow-x-auto">
          <table className="w-full min-w-[960px] border-collapse text-left">
            <thead className="text-[11.5px] font-semibold text-subtle-foreground uppercase">
              <tr>{["Configuration", "Turns", "Failed", "Cached", "Tokens per turn", "Usage per turn", "Time per turn", "Forecast error", "Ratings", "Confidence", "Suggestion"]
                .map((h) => <th key={h} scope="col" className="px-3 py-2.5 font-semibold">{h}</th>)}</tr>
            </thead>
            <tbody>
              {groups.map((g) => <GroupRow key={g.key} group={g} />)}
              <tr data-empty hidden={groups.length > 0} className="border-t border-border">
                <td colSpan={11} className="px-3 py-8 text-center text-muted-foreground">
                  {rows.length ? "No turns match these filters." : "No routed turns recorded yet."}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </Panel>
    </main>
  );
}

/** A self-contained HTML file: the app's own components, rendered once, with the app's stylesheet inlined. */
export function reportHtml(rows: Observation[], look: ReportTheme = { css: "" }): string {
  const body = renderToStaticMarkup(<ReportBody rows={rows} />);
  const theme = look.theme ? ` data-theme="${escapeAttr(look.theme)}"` : "";
  // The page scrolls with the app's own scrollbar.
  const cls = ` class="${escapeAttr(["scroll-thumb", look.className].filter(Boolean).join(" "))}"`;
  return `<!doctype html>
<html lang="en"${theme}${cls}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>m4code · Intelligence report</title>
<style>${safeCss(look.css)}</style>
</head>
<body class="bg-background text-foreground antialiased">
${body}
<script>
(()=>{
  const DATA=${safeJson(rows)};
  const kpis=${kpis.toString()};
  const picked={role:"",model:"",effort:""};
  const render=()=>{
    const shown=DATA.filter(r=>Object.entries(picked).every(([k,v])=>!v||r[k]===v));
    kpis(shown).forEach(([,value,sub],i)=>{
      document.querySelector('[data-kpi="'+i+'"]').textContent=value;
      document.querySelector('[data-kpi-sub="'+i+'"]').textContent=sub;
    });
    let visible=0;
    for(const tr of document.querySelectorAll("tr[data-role]")){
      const hide=Object.entries(picked).some(([k,v])=>v&&tr.dataset[k]!==v);
      tr.hidden=hide;if(!hide)visible++;
    }
    document.querySelector("tr[data-empty]").hidden=visible>0;
  };
  for(const b of document.querySelectorAll("[data-filter]"))b.addEventListener("click",()=>{
    picked[b.dataset.filter]=b.dataset.value;
    for(const o of document.querySelectorAll('[data-filter="'+b.dataset.filter+'"]'))o.setAttribute("aria-pressed",String(o===b));
    render();
  });
})();
</script>
</body>
</html>`;
}

/** The running app's stylesheets and theme, so the exported file matches what the user sees. */
export function currentTheme(): ReportTheme {
  const parts: string[] = [];
  for (const sheet of Array.from(document.styleSheets)) {
    try { for (const rule of Array.from(sheet.cssRules)) parts.push(rule.cssText); } catch { /* another origin's sheet */ }
  }
  const root = document.documentElement;
  return { css: parts.join("\n"), theme: root.dataset.theme, className: root.className };
}
