import { useEffect, useState } from "react";
import { ArrowDown, ArrowUp, ChevronRight, GripVertical, MoreHorizontal, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { modelCatalog } from "@/components/ModelPicker";
import { modelEfforts } from "@/composer/controls.logic";
import { config, defaults, path, roleNames, tiers, type Config, type Choice, type Role } from "@/intelligence/config";
import type { Observation } from "@/intelligence/report";
import { OutcomeSummary } from "@/intelligence/OutcomeSummary";
import { call } from "@/runtime/api";
import { useAppStore } from "@/runtime/store";
import { Button, buttonVariants } from "@/ui/button";
import { Checkbox } from "@/ui/checkbox";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/ui/collapsible";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/ui/dropdown-menu";
import { Input } from "@/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/ui/select";
import { Switch } from "@/ui/switch";
import { Textarea } from "@/ui/textarea";
import { SettingsSection, SettingRow } from "./rows";
import { writeSetting } from "./writer";

const field = "min-w-0 max-w-full rounded-md border bg-background px-2 py-1.5 text-sm";
const tabs = ["Roles", "Strategy", "Subscriptions", "Insights"];
const keyOf = (v: Choice) => v.harness + ":" + v.model;
// Radix Select cannot hold an empty value, so the harness default gets a stand-in.
const DEFAULT = "__default";

export function IntelligenceSection() {
  const c = config(useAppStore((s) => s.settings));
  const [tab, select] = useState("Roles");
  const save = (patch: Partial<Config>) => writeSetting(path, { ...c, ...patch });
  const toggle = (key: "enabled" | "strict" | "delegation" | "background", label: string, description: string) =>
    <SettingRow label={label} description={description} control={<Switch aria-label={label} checked={c[key]} onCheckedChange={(value) => save({ [key]: value })} />} />;
  return <>
    <div className="flex flex-wrap gap-1 border-b px-4 pb-2 md:px-6">
      {tabs.map((name) => <Button key={name} size="sm" variant={tab === name ? "secondary" : "ghost"} aria-pressed={tab === name} onClick={() => select(name)}>{name}</Button>)}
    </div>
    {tab === "Roles" && <>
      {toggle("enabled", "Auto for new sessions", "Choose models by role and remaining capacity. You can still pick a model manually.")}
      <Roles c={c} save={save} />
    </>}
    {tab === "Strategy" && <SettingsSection title="Spending and assistance">
      <SettingRow label="Spending strategy" description="Efficient favors lower usage. Max favors your ranking. Auto adapts to your pace." control={
        <select className={field} aria-label="Strategy" value={c.strategy} onChange={(e) => save({ strategy: e.target.value })}>{["Efficient","Auto","Max"].map((s) => <option key={s}>{s}</option>)}</select>} />
      <SettingRow label={"Reserve · " + c.reserve + "%"} description="Keep capacity for unexpected work." control={
        <input aria-label="Reserve percentage" type="range" min={0} max={50} step={5} value={c.reserve} onChange={(e) => save({ reserve: e.target.valueAsNumber })} />} />
      {toggle("strict", "Protect reserve", "Require an override when Auto cannot safely fit the request. Provider readings can be delayed.")}
      {toggle("delegation", "Allow consultations", "Let Auto sessions request scoped help within existing agent permissions.")}
      {c.delegation && <SettingRow label="Concurrent helpers" control={<select className={field} aria-label="Concurrent helpers" value={c.concurrency} onChange={(e) => save({ concurrency: Number(e.target.value) })}>{[1,2,3].map((n) => <option key={n}>{n}</option>)}</select>} />}
      {toggle("background", "Background reviews", "Run approved read-only jobs in separate worktrees when both usage windows have surplus. Interactive work comes first.")}
      {c.background && <Backlog />}
    </SettingsSection>}
    {tab === "Subscriptions" && <Subscriptions c={c} />}
    {tab === "Insights" && <Insights />}
  </>;
}

function Roles({ c, save }: { c: Config; save: (patch: Partial<Config>) => void }) {
  const infos = useAppStore((s) => s.harnesses);
  const catalog = modelCatalog(infos).map((m) => ({ harness: m.harness, model: m.id, name: m.harnessName + " · " + m.name, effort: "" }));
  const [name, select] = useState("Premium");
  const [custom, setCustom] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const names = [...tiers, ...roleNames(c)];
  const role = c.roles[name] ?? { choices: [] };
  const base = tiers.includes(name) ? undefined : defaults[name] ?? role.base ?? "Standard";
  const update = (patch: Partial<Role>) => save({ roles: { ...c.roles, [name]: { ...role, ...patch } } });
  const move = (a: number, b: number) => {
    const choices = [...role.choices];
    if (!choices[a] || !choices[b]) return;
    choices.splice(b, 0, ...choices.splice(a, 1));
    update({ choices });
  };
  const affected = names.filter((n) => c.roles[n]?.choices.some((v) => keyOf(v) === from));
  const replacement = catalog.find((v) => keyOf(v) === to);
  const pickRole = <Select value={name} onValueChange={select}>
    <SelectTrigger aria-label="Edit role" className="w-full md:w-56"><SelectValue /></SelectTrigger>
    <SelectContent>
      {names.map((n) => <SelectItem key={n} value={n}>{n}{tiers.includes(n) ? ` · ${c.roles[n]?.choices.length ?? 0}` : ""}</SelectItem>)}
    </SelectContent>
  </Select>;
  return <SettingsSection title="Model preferences" footnote="Only listed models are eligible. Unavailable choices stay saved across devices.">
    <div className="grid gap-3 p-3 text-sm">
      <div className="flex flex-col gap-1">
        {pickRole}
        {base && <p className="text-xs text-muted-foreground">{role.choices.length ? "Overrides " : "Inherits "}{base}. Clear the list to use the default.</p>}
      </div>
      {role.choices.length > 0 && <ol className="flex flex-col gap-1">
        {role.choices.map((v, i) => {
          const match = catalog.find((m) => keyOf(m) === keyOf(v));
          const efforts = modelEfforts(infos.find((h) => h.harness === v.harness), v.model);
          const unsupported = match && v.effort && efforts.length > 0 && !efforts.some((e) => e === v.effort);
          return <li key={i} draggable onDragStart={(e) => e.dataTransfer.setData("application/x-role-index", String(i))}
            onDragOver={(e) => e.preventDefault()} onDrop={(e) => { const index = e.dataTransfer.getData("application/x-role-index"); if (index) move(Number(index), i); }}
            className="flex items-center gap-2 rounded-lg bg-card py-1 pr-1 pl-2">
            <GripVertical aria-hidden className="size-4 shrink-0 cursor-grab text-subtle-foreground max-md:hidden" />
            <span className="w-4 shrink-0 text-xs text-muted-foreground tabular-nums">{i + 1}</span>
            <div className="min-w-0 flex-1">
              <div className="truncate" title={match?.name}>{match?.name ?? keyOf(v) + " (unavailable)"}</div>
              {unsupported && <div className="text-xs text-destructive">{v.effort} is not supported here. Auto skips it.</div>}
            </div>
            <Select value={v.effort || DEFAULT} onValueChange={(effort) => update({ choices: role.choices.map((x, j) => i === j ? { ...x, effort: effort === DEFAULT ? "" : effort } : x) })}>
              <SelectTrigger size="sm" aria-label={"Effort for " + v.model} className="shrink-0 bg-transparent"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value={DEFAULT}>Default</SelectItem>
                {[...new Set([...efforts, v.effort])].filter(Boolean).map((s) => <SelectItem key={s} value={s}>{s}</SelectItem>)}
              </SelectContent>
            </Select>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button size="icon-sm" variant="ghost" aria-label={"More for " + (match?.name ?? v.model)}><MoreHorizontal /></Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-40">
                <DropdownMenuItem disabled={!i} onSelect={() => move(i, i - 1)}><ArrowUp />Move up</DropdownMenuItem>
                <DropdownMenuItem disabled={i === role.choices.length - 1} onSelect={() => move(i, i + 1)}><ArrowDown />Move down</DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={() => update({ choices: role.choices.filter((_, j) => i !== j) })}><Trash2 />Remove</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </li>;
        })}
      </ol>}
      <Select value="" onValueChange={(key) => {
        const v = catalog.find((m) => keyOf(m) === key);
        if (v) update({ choices: [...role.choices, { harness: v.harness, model: v.model, effort: "" }] });
      }} disabled={!catalog.length}>
        <SelectTrigger aria-label="Add model" className="w-full bg-transparent"><SelectValue placeholder={catalog.length ? "Add a model" : "Enable a model in Harnesses first"} /></SelectTrigger>
        <SelectContent>{catalog.map((v) => <SelectItem key={keyOf(v)} value={keyOf(v)}>{v.name}</SelectItem>)}</SelectContent>
      </Select>
      <Textarea key={name} aria-label="Role instructions" placeholder="Optional instructions for this role" defaultValue={role.instructions} onBlur={(e) => { if (e.target.value !== (role.instructions ?? "")) update({ instructions: e.target.value }); }} />
      <Collapsible className="border-t border-border pt-2">
        <CollapsibleTrigger asChild>
          <Button size="sm" variant="ghost" className="group -ml-2 text-muted-foreground"><ChevronRight className="transition-transform group-data-[state=open]:rotate-90" />Custom roles and bulk changes</Button>
        </CollapsibleTrigger>
        <CollapsibleContent className="grid gap-3 pt-2">
          <div className="flex gap-2">
            <Input placeholder="New role name" aria-label="New role name" value={custom} onChange={(e) => setCustom(e.target.value)} />
            <Button size="sm" variant="outline" className="h-9" disabled={!/^[a-z][a-z0-9 -]{0,47}$/i.test(custom.trim()) || names.some((n) => n.toLowerCase() === custom.trim().toLowerCase())}
              onClick={() => { save({ roles: { ...c.roles, [custom.trim()]: { choices: [], base: "Standard" } } }); select(custom.trim()); setCustom(""); }}>Create role</Button>
          </div>
          <p className="text-xs text-muted-foreground">Replace a model in several roles at once.</p>
          <div className="grid gap-2 md:grid-cols-2">
            <Select value={from} onValueChange={(v) => { setFrom(v); setSelected([]); }}>
              <SelectTrigger aria-label="Replace model" className="w-full"><SelectValue placeholder="Current model" /></SelectTrigger>
              <SelectContent>{[...new Set(Object.values(c.roles).flatMap((r) => r.choices.map(keyOf)))].map((k) => <SelectItem key={k} value={k}>{catalog.find((m) => keyOf(m) === k)?.name ?? k}</SelectItem>)}</SelectContent>
            </Select>
            <Select value={to} onValueChange={setTo}>
              <SelectTrigger aria-label="Replacement" className="w-full"><SelectValue placeholder="Replacement" /></SelectTrigger>
              <SelectContent>{catalog.map((v) => <SelectItem key={keyOf(v)} value={keyOf(v)}>{v.name}</SelectItem>)}</SelectContent>
            </Select>
          </div>
          {affected.length > 0 && <div className="flex flex-wrap gap-x-4 gap-y-2">{affected.map((n) => <label key={n} className="flex items-center gap-2">
            <Checkbox checked={selected.includes(n)} onCheckedChange={(on) => setSelected(on === true ? [...selected, n] : selected.filter((s) => s !== n))} />{n}</label>)}</div>}
          <Button size="sm" className="w-fit" disabled={!selected.length || !replacement || from === to} onClick={() => {
            if (!replacement) return;
            const roles = { ...c.roles };
            for (const n of selected) {
              const r = roles[n];
              if (r) roles[n] = { ...r, choices: r.choices.map((v) => keyOf(v) === from ? { ...v, harness: replacement.harness, model: replacement.model } : v) };
            }
            save({ roles }); setFrom(""); setSelected([]);
          }}>Replace selected</Button>
        </CollapsibleContent>
      </Collapsible>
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
