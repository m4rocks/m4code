import { useEffect, useState } from "react";
import { toast } from "sonner";
import { config, path, type Config } from "@/intelligence/config";
import type { Observation } from "@/intelligence/report";
import { OutcomeSummary } from "@/intelligence/OutcomeSummary";
import { call } from "@/runtime/api";
import { useAppStore } from "@/runtime/store";
import { Button, buttonVariants } from "@/ui/button";
import { Slider } from "@/ui/slider";
import { Switch } from "@/ui/switch";
import { SettingsSection, SettingRow } from "./rows";
import { writeSetting } from "./writer";

const field = "min-w-0 max-w-full rounded-md border bg-background px-2 py-1.5 text-sm";
const tabs = ["Auto", "Subscriptions", "Insights"];

export function IntelligenceSection() {
  const c = config(useAppStore((s) => s.settings));
  const [tab, select] = useState("Auto");
  const save = (patch: Partial<Config>) => writeSetting(path, { ...c, ...patch });
  return <>
    <div className="flex flex-wrap gap-1 border-b px-4 pb-2 md:px-6">
      {tabs.map((name) => <Button key={name} size="sm" variant={tab === name ? "secondary" : "ghost"} aria-pressed={tab === name} onClick={() => select(name)}>{name}</Button>)}
    </div>
    {tab === "Auto" && <SettingsSection title="Auto" footnote="You always pick the agent and model. Changing effort can make the agent reread the whole conversation, so Auto changes it when the cache is already gone, or after the session struggles.">
      <SettingRow label="Auto effort" description="Set how much a session thinks from what you ask: less for small edits, more for planning, debugging and review. It goes up after two failed or undone turns, or a “Too shallow” rating."
        control={<Switch aria-label="Auto effort" checked={c.autoEffort} onCheckedChange={(autoEffort) => save({ autoEffort })} />} />
      <SettingRow label="Context scout" description="Run a fast read-only scout to gather a compact Context Pack before heavy planning or debugging starts when a smaller subagent model is available."
        control={<Switch aria-label="Context scout" checked={c.scout} onCheckedChange={(scout) => save({ scout })} />} />
      <SettingRow label="Agent suggestions" description="Suggest another agent when the current one is running low or spending too fast, when this session's cache has expired so switching is cheap, or when another subscription is about to reset unused."
        control={<Switch aria-label="Agent suggestions" checked={c.suggestions} onCheckedChange={(suggestions) => save({ suggestions })} />} />
      {c.suggestions && <SettingRow label={"Running low below " + c.reserve + "%"} description="When an agent has less than this left of a usage window, m4code suggests one with more room.">
        <div className="pt-2"><Slider aria-label="Running low threshold" min={5} max={50} step={5} value={[c.reserve]} onValueChange={([reserve]) => { if (reserve !== undefined) save({ reserve }); }} /></div>
      </SettingRow>}
    </SettingsSection>}
    {tab === "Subscriptions" && <Subscriptions c={c} />}
    {tab === "Insights" && <Insights />}
  </>;
}

function Subscriptions({ c }: { c: Config }) {
  const windows = useAppStore((s) => s.usage);
  const infos = useAppStore((s) => s.harnesses);
  type Forecast = { harness: string; id: string; turns: number | null; samples: number; stale: boolean };
  const [forecast, setForecast] = useState<Forecast[]>([]);
  useEffect(() => {
    let active = true;
    void call<Forecast[]>("intelligence.forecast").then((data) => { if (active) setForecast(data); }).catch(() => undefined);
    return () => { active = false; };
  }, [windows]);
  return <SettingsSection title="Subscription windows" footnote="Pace is an estimate based on provider readings. Limits may overlap.">
    {!windows.length && <p className="py-4 text-sm text-muted-foreground">No usage readings yet.</p>}
    {windows.map((w) => {
      const estimate = forecast.find((r) => r.harness === w.harness && r.id === w.id);
      const name = infos.find((h) => h.harness === w.harness)?.name ?? w.harness;
      const notes = estimate ? [
        estimate.stale && "Reading may be stale",
        estimate.turns === null ? "Forecast unavailable" : "About " + estimate.turns + " turns across all models before reset (" + estimate.samples + " samples)",
      ].filter(Boolean).join(" · ") : "";
      return <SettingRow key={w.harness + w.id} label={name + " · " + w.label}
      description={w.resetsAt ? "Resets " + new Date(w.resetsAt).toLocaleString() : "Reset unknown"}
      control={w.usedPct === null ? "Unknown" : Math.round(100-w.usedPct) + "% left"}>
      <div className="h-2 overflow-hidden rounded-full bg-muted"><div className="h-full bg-primary" style={{ width: (100-(w.usedPct ?? 100)) + "%" }} /></div>
      <p className="text-xs text-muted-foreground">{w.usedPct !== null && 100 - w.usedPct < c.reserve ? "Running low · " : ""}{w.pace.kind === "unknown" ? "Pace unknown" : w.pace.kind === "onPace" ? "On pace" : Math.round(w.pace.points) + " points " + w.pace.kind}</p>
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
    {!rows.length && <p className="py-4 text-sm text-muted-foreground">Finish a turn to see outcomes here.</p>}
    {rows.slice(0, 50).map((r) => <SettingRow key={r.id} label={[r.role,r.model,r.effort].filter(Boolean).join(" · ")} description={r.reason || undefined}
      control={<select aria-label="Rate outcome" className={field} value={r.feedback ?? ""} onChange={async (e) => {
        const feedback = e.target.value;
        try {
          await call("intelligence.feedback", { id: r.id, feedback });
          setRows(rows.map((v) => v.id === r.id ? { ...v, feedback } : v));
        } catch { toast.error("Could not save the rating"); }
      }}><option disabled value="">Rate</option>{["Helpful","Too shallow","Too verbose","Missed the point"].map((v) => <option key={v}>{v}</option>)}</select>}>
      <p className="text-xs text-muted-foreground">{new Date(r.at).toLocaleString()} · {r.kind} · {r.failed ? "Failed" : "Completed"} · {r.input ?? "—"} input · {r.cached ?? "—"} cached</p>
    </SettingRow>)}
  </SettingsSection>;
}
