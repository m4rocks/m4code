import { useEffect, useState } from "react";
import { ArrowDown, ArrowUp, GripVertical, MoreHorizontal, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { modelCatalog } from "@/components/ModelPicker";
import { modelEfforts } from "@/composer/controls.logic";
import { config, path, ROLES, type Config, type Entry } from "@/intelligence/config";
import { favoriteModelsSetting } from "@/settings/settings.logic";
import type { Observation } from "@/intelligence/report";
import { OutcomeSummary } from "@/intelligence/OutcomeSummary";
import { call } from "@/runtime/api";
import { useAppStore } from "@/runtime/store";
import { Button, buttonVariants } from "@/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/ui/dropdown-menu";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/ui/select";
import { Switch } from "@/ui/switch";
import { SettingsSection, SettingRow } from "./rows";
import { writeSetting } from "./writer";

const field = "min-w-0 max-w-full rounded-md border bg-background px-2 py-1.5 text-sm";
const tabs = ["Roster", "Strategy", "Subscriptions", "Insights"];
const keyOf = (v: { harness: string; model: string }) => v.harness + ":" + v.model;
// Radix Select cannot hold an empty value, so the harness default gets a stand-in.
const DEFAULT = "__default";

export function IntelligenceSection() {
  const c = config(useAppStore((s) => s.settings));
  const [tab, select] = useState("Roster");
  const save = (patch: Partial<Config>) => writeSetting(path, { ...c, ...patch });
  const toggle = (key: "enabled" | "strict" | "delegation" | "background" | "effortScaling" | "scout", label: string, description: string) =>
    <SettingRow label={label} description={description} control={<Switch aria-label={label} checked={c[key]} onCheckedChange={(value) => save({ [key]: value })} />} />;
  return <>
    <div className="flex flex-wrap gap-1 border-b px-4 pb-2 md:px-6">
      {tabs.map((name) => <Button key={name} size="sm" variant={tab === name ? "secondary" : "ghost"} aria-pressed={tab === name} onClick={() => select(name)}>{name}</Button>)}
    </div>
    {tab === "Roster" && <>
      {toggle("enabled", "Auto", "Pick a model for each task from your roster and remaining usage. Choose Auto in the model picker, or a model yourself.")}
      <Roster c={c} save={save} />
    </>}
    {tab === "Strategy" && <SettingsSection title="Spending and assistance">
      <SettingRow label="Spending strategy" description="Efficient favors lower usage. Max favors your ranking. Auto adapts to your pace." control={
        <select className={field} aria-label="Strategy" value={c.strategy} onChange={(e) => save({ strategy: e.target.value })}>{["Efficient","Auto","Max"].map((s) => <option key={s}>{s}</option>)}</select>} />
      <SettingRow label={"Reserve · " + c.reserve + "%"} description="Keep capacity for unexpected work." control={
        <input aria-label="Reserve percentage" type="range" min={0} max={50} step={5} value={c.reserve} onChange={(e) => save({ reserve: e.target.valueAsNumber })} />} />
      {toggle("strict", "Protect reserve", "Require an override when Auto cannot safely fit the request. Provider readings can be delayed.")}
      {toggle("effortScaling", "Dynamic effort scaling", "Step thinking effort down for trivial follow-ups and up on retries or complex prompts without breaking prompt cache.")}
      {toggle("delegation", "Allow consultations", "Let Auto sessions request scoped help within existing agent permissions.")}
      {c.delegation && toggle("scout", "Context scout", "Run a fast read-only scout to gather a compact Context Pack before heavy Think starts.")}
      {c.delegation && <SettingRow label="Concurrent helpers" control={<select className={field} aria-label="Concurrent helpers" value={c.concurrency} onChange={(e) => save({ concurrency: Number(e.target.value) })}>{[1,2,3].map((n) => <option key={n}>{n}</option>)}</select>} />}
      {toggle("background", "Background reviews", "Run approved read-only jobs in separate worktrees when both usage windows have surplus. Interactive work comes first.")}
      {c.background && <Backlog />}
    </SettingsSection>}
    {tab === "Subscriptions" && <Subscriptions c={c} />}
    {tab === "Insights" && <Insights />}
  </>;
}

function Roster({ c, save }: { c: Config; save: (patch: Partial<Config>) => void }) {
  const infos = useAppStore((s) => s.harnesses);
  const favorites = favoriteModelsSetting(useAppStore((s) => s.settings)).join(",");
  const catalog = modelCatalog(infos).map((m) => ({ harness: m.harness, model: m.id, name: m.harnessName + " · " + m.name }));
  // While the user has no roster, the host suggests one from every model; editing it saves it as theirs.
  const [suggestion, setSuggestion] = useState<Entry[]>([]);
  const saved = c.roster.length > 0;
  useEffect(() => {
    if (saved) return;
    let active = true;
    void call<{ roster: Entry[] }>("intelligence.roster").then((r) => { if (active) setSuggestion(r.roster); }).catch(() => undefined);
    return () => { active = false; };
  }, [saved, infos, favorites]);
  const roster = saved ? c.roster : suggestion;
  const write = (next: Entry[]) => save({ roster: next });
  const patch = (i: number, change: Partial<Entry>) => write(roster.map((e, j) => (i === j ? { ...e, ...change } : e)));
  const move = (a: number, b: number) => {
    const next = [...roster];
    if (!next[a] || !next[b]) return;
    next.splice(b, 0, ...next.splice(a, 1));
    write(next);
  };
  return <SettingsSection title="Roster" footnote="Auto picks from these models, top first, for the work each is tagged with. A role with no model tagged can use any of them.">
    <div className="grid grid-cols-1 gap-3 p-3 text-sm">
      {!saved && roster.length > 0 && <p className="text-xs text-muted-foreground">Suggested from your starred models, or each agent's main and small model. Change anything to make it your own.</p>}
      {roster.length > 0 && <ol className="flex flex-col gap-1">
        {roster.map((v, i) => {
          const match = catalog.find((m) => keyOf(m) === keyOf(v));
          const efforts = modelEfforts(infos.find((h) => h.harness === v.harness), v.model);
          const unsupported = match && v.effort && efforts.length > 0 && !efforts.some((e) => e === v.effort);
          return <li key={keyOf(v) + i} draggable onDragStart={(e) => e.dataTransfer.setData("application/x-roster-index", String(i))}
            onDragOver={(e) => e.preventDefault()} onDrop={(e) => { const index = e.dataTransfer.getData("application/x-roster-index"); if (index) move(Number(index), i); }}
            className="flex flex-col gap-1.5 rounded-lg bg-card py-2 pr-1 pl-2">
            <div className="flex items-center gap-2">
              <GripVertical aria-hidden className="size-4 shrink-0 cursor-grab text-subtle-foreground max-md:hidden" />
              <span className="w-4 shrink-0 text-xs text-muted-foreground tabular-nums">{i + 1}</span>
              <div className="min-w-0 flex-1">
                <div className="truncate" title={match?.name}>{match?.name ?? keyOf(v) + " (unavailable)"}</div>
                {unsupported && <div className="text-xs text-destructive">{v.effort} is not supported here. Auto skips it.</div>}
              </div>
              <Select value={v.effort || DEFAULT} onValueChange={(effort) => patch(i, { effort: effort === DEFAULT ? "" : effort })}>
                <SelectTrigger size="sm" aria-label={"Effort for " + v.model} className="shrink-0 bg-transparent"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value={DEFAULT}>Default</SelectItem>
                  {[...new Set([...efforts, v.effort])].filter(Boolean).map((e) => <SelectItem key={e} value={e}>{e}</SelectItem>)}
                </SelectContent>
              </Select>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button size="icon-sm" variant="ghost" aria-label={"More for " + (match?.name ?? v.model)}><MoreHorizontal /></Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-40">
                  <DropdownMenuItem disabled={!i} onSelect={() => move(i, i - 1)}><ArrowUp />Move up</DropdownMenuItem>
                  <DropdownMenuItem disabled={i === roster.length - 1} onSelect={() => move(i, i + 1)}><ArrowDown />Move down</DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onSelect={() => write(roster.filter((_, j) => i !== j))}><Trash2 />Remove</DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
            <div role="group" aria-label={"Roles for " + (match?.name ?? v.model)} className="flex flex-wrap gap-1 md:pl-10 max-md:pl-6">
              {ROLES.map((role) => {
                const on = v.roles.includes(role.name);
                // Small on purpose: four finger-sized circles per model made the list hard to scan on a phone.
                return <Button key={role.name} size="xs" variant="ghost" title={role.hint} aria-pressed={on} data-touch="off"
                  className="h-7 rounded-full px-2.5 text-muted-foreground aria-pressed:bg-secondary aria-pressed:text-secondary-foreground"
                  onClick={() => patch(i, { roles: on ? v.roles.filter((r) => r !== role.name) : [...v.roles, role.name] })}>{role.name}</Button>;
              })}
            </div>
          </li>;
        })}
      </ol>}
      <Select value="" onValueChange={(key) => {
        const v = catalog.find((m) => keyOf(m) === key);
        if (v) write([...roster, { harness: v.harness, model: v.model, effort: "", roles: ["Think", "Build", "Review"] }]);
      }} disabled={!catalog.length}>
        <SelectTrigger aria-label="Add model" className="w-full bg-transparent"><SelectValue placeholder={catalog.length ? "Add a model" : "Enable a model in Harnesses first"} /></SelectTrigger>
        <SelectContent>{catalog.map((v) => <SelectItem key={keyOf(v)} value={keyOf(v)}>{v.name}</SelectItem>)}</SelectContent>
      </Select>
      {saved && <Button size="sm" variant="ghost" className="w-fit text-muted-foreground" onClick={() => write([])}>Go back to the suggested roster</Button>}
    </div>
  </SettingsSection>;
}

function Backlog() {
  const projects = useAppStore((s) => s.projects).filter((p) => p.trusted);
  const [project, setProject] = useState("");
  const [task, setTask] = useState("");
  type Job = { id: string; project: string; task: string };
  const [jobs, setJobs] = useState<Job[]>([]);
  const [busy, setBusy] = useState(false);
  const change = async (args: Record<string, string>) => {
    setBusy(true);
    try {
      setJobs(await call<Job[]>("intelligence.backlog", args));
      if (args.task) setTask("");
    } catch { toast.error("Could not update this device’s review queue."); }
    finally { setBusy(false); }
  };
  useEffect(() => {
    let active = true;
    void call<Job[]>("intelligence.backlog").then((data) => { if (active) setJobs(data); }).catch(() => toast.error("Review queue unavailable"));
    return () => { active = false; };
  }, []);
  return <div className="grid gap-2 p-3 text-sm">
    <strong>Approved reviews on this device</strong>
    <select aria-label="Project for review" value={project} className={field} onChange={(e) => setProject(e.target.value)}>
      <option value="">Select a trusted project</option>
      {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
    </select>
    <textarea className={field} value={task} maxLength={4000} onChange={(e) => setTask(e.target.value)} aria-label="Review task" placeholder="What should the reviewer check?" />
    <Button size="sm" disabled={busy || !project || !task.trim()} onClick={() => void change({ task, project })}>Approve one review</Button>
    {jobs.map((j) => <SettingRow key={j.id} label={projects.find((p) => p.id === j.project)?.name ?? "Unavailable project"} description={j.task}
      control={<Button size="sm" variant="outline" disabled={busy} onClick={() => void change({ remove: j.id })}>Remove</Button>} />)}
  </div>;
}

function Subscriptions({ c }: { c: Config }) {
  const windows = useAppStore((s) => s.usage);
  const infos = useAppStore((s) => s.harnesses);
  type Forecast = { harness: string; id: string; turns: number | null; held: number; samples: number; stale: boolean };
  const [forecast, setForecast] = useState<Forecast[]>([]);
  useEffect(() => {
    let active = true;
    void call<Forecast[]>("intelligence.forecast").then((data) => { if (active) setForecast(data); }).catch(() => undefined);
    return () => { active = false; };
  }, [windows]);
  return <SettingsSection title="Subscription windows" footnote="Pace is an estimate based on provider readings. Limits may overlap.">
    {!windows.length && <p className="py-4 text-sm text-muted-foreground">No usage readings yet. Auto cannot estimate available capacity.</p>}
    {windows.map((w) => {
      const estimate = forecast.find((r) => r.harness === w.harness && r.id === w.id);
      const name = infos.find((h) => h.harness === w.harness)?.name ?? w.harness;
      const notes = estimate ? [
        estimate.stale && "Reading may be stale",
        estimate.held > 0.05 && estimate.held.toFixed(1) + " points reserved for running sessions",
        estimate.turns === null ? "Forecast unavailable" : "About " + estimate.turns + " turns across all models before reset (" + estimate.samples + " samples)",
      ].filter(Boolean).join(" · ") : "";
      return <SettingRow key={w.harness + w.id} label={name + " · " + w.label}
      description={w.resetsAt ? "Resets " + new Date(w.resetsAt).toLocaleString() : "Reset unknown"}
      control={w.usedPct === null ? "Unknown" : Math.round(100-w.usedPct) + "% left"}>
      <div className="h-2 overflow-hidden rounded-full bg-muted"><div className="h-full bg-primary" style={{ width: (100-(w.usedPct ?? 100)) + "%" }} /></div>
      <p className="text-xs text-muted-foreground">Reserve {c.reserve}% · {w.pace.kind === "unknown" ? "Pace unknown" : w.pace.kind === "onPace" ? "On pace" : Math.round(w.pace.points) + " points " + w.pace.kind}</p>
      {notes && <p className="text-xs text-muted-foreground">{notes}</p>}
    </SettingRow>;
    })}
  </SettingsSection>;
}

async function download(rows: Observation[], html: boolean) {
  // The report renders with React's server renderer, which only loads when someone exports.
  const report = html ? await import("@/intelligence/report") : null;
  const body = report ? report.reportHtml(rows, report.currentTheme()) : JSON.stringify(rows);
  const url = URL.createObjectURL(new Blob([body], { type: html ? "text/html" : "application/json" }));
  const a = document.createElement("a");
  a.href = url; a.download = "m4code-intelligence." + (html ? "html" : "json"); a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function Insights() {
  const [rows, setRows] = useState<Observation[]>([]);
  useEffect(() => {
    let active = true;
    void call<Observation[]>("intelligence.history").then((data) => { if (active) setRows(data); }).catch(() => toast.error("Could not load insights"));
    return () => { active = false; };
  }, []);
  return <SettingsSection title="Observed outcomes" footnote="Reports include routing metadata and feedback. Prompts and replies are excluded.">
    {rows.length > 0 && <div className="p-3"><OutcomeSummary rows={rows} /></div>}
    <div className="flex flex-wrap gap-2 p-3">
      <Button size="sm" onClick={() => void download(rows,true)}>HTML report</Button>
      <Button size="sm" variant="outline" onClick={() => void download(rows,false)}>Export JSON</Button>
      <label className={buttonVariants({ variant: "outline", size: "sm" }) + " cursor-pointer"}>Import JSON<input className="sr-only" type="file" accept=".json" onChange={async (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        try {
          if (file.size > 4_000_000) throw Error();
          await call("intelligence.import", { rows: JSON.parse(await file.text()) });
          setRows(await call<Observation[]>("intelligence.history"));
        } catch { toast.error("Could not import observations. Select an m4code JSON export under 4 MB."); }
      }} /></label>
    </div>
    {!rows.length && <p className="py-4 text-sm text-muted-foreground">Finish a turn with Auto to see outcomes here.</p>}
    {rows.slice(0, 50).map((r) => <SettingRow key={r.id} label={[r.role,r.model,r.effort].filter(Boolean).join(" · ")} description={r.reason}
      control={<select aria-label="Rate outcome" className={field} value={r.feedback ?? ""} onChange={async (e) => {
        const feedback = e.target.value;
        await call("intelligence.feedback", { id: r.id, feedback });
        setRows(rows.map((v) => v.id === r.id ? { ...v, feedback } : v));
      }}><option disabled value="">Rate</option>{["Helpful","Too shallow","Too verbose","Missed the point"].map((v) => <option key={v}>{v}</option>)}</select>}>
      <p className="text-xs text-muted-foreground">{new Date(r.at).toLocaleString()} · {r.kind} · {r.failed ? "Failed" : "Completed"} · {r.input ?? "—"} input · {r.cached ?? "—"} cached</p>
    </SettingRow>)}
  </SettingsSection>;
}
