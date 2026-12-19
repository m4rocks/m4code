import { useEffect, useState } from "react";
import { toast } from "sonner";
import type { Observation } from "@/intelligence/report";
import { OutcomeSummary } from "@/intelligence/OutcomeSummary";
import { call } from "@/runtime/api";
import { Button, buttonVariants } from "@/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/ui/select";
import { SettingsSection, SettingRow } from "./rows";

const RATINGS = ["Helpful", "Too shallow", "Too verbose", "Missed the point"];
const SHOWN = 50;

async function download(rows: Observation[], html: boolean) {
  // The report renders with React's server renderer, which only loads when someone exports.
  const report = html ? await import("@/intelligence/report") : null;
  const body = report ? report.reportHtml(rows, report.currentTheme()) : JSON.stringify(rows);
  const url = URL.createObjectURL(new Blob([body], { type: html ? "text/html" : "application/json" }));
  const a = document.createElement("a");
  a.href = url; a.download = "m4code-intelligence." + (html ? "html" : "json"); a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Settings → Sessions → Outcomes: how finished turns went, their ratings, and the report export. */
export function OutcomesSection() {
  const [rows, setRows] = useState<Observation[]>([]);
  useEffect(() => {
    let active = true;
    void call<Observation[]>("intelligence.history").then((data) => { if (active) setRows(data); }).catch(() => toast.error("Could not load insights"));
    return () => { active = false; };
  }, []);
  const rate = async (id: string, feedback: string) => {
    try {
      await call("intelligence.feedback", { id, feedback });
      setRows((all) => all.map((v) => v.id === id ? { ...v, feedback } : v));
    } catch { toast.error("Could not save the rating"); }
  };
  return <SettingsSection title="Outcomes" footnote="Reports include routing metadata and feedback. Prompts and replies are excluded.">
    <SettingRow label="Report" description="Export every recorded turn as a self-contained HTML report or as JSON, or import a JSON export from another device."
      control={<div className="flex flex-wrap gap-2 max-sm:col-span-full">
        <Button size="sm" disabled={!rows.length} onClick={() => void download(rows,true)}>HTML report</Button>
        <Button size="sm" variant="outline" disabled={!rows.length} onClick={() => void download(rows,false)}>Export JSON</Button>
        <label className={buttonVariants({ variant: "outline", size: "sm" }) + " cursor-pointer"}>Import JSON<input className="sr-only" type="file" accept=".json" onChange={async (e) => {
          const input = e.currentTarget;
          const file = input.files?.[0];
          if (!file) return;
          try {
            if (file.size > 4_000_000) throw Error();
            await call("intelligence.import", { rows: JSON.parse(await file.text()) });
            setRows(await call<Observation[]>("intelligence.history"));
          } catch { toast.error("Could not import observations. Select an m4code JSON export under 4 MB."); }
          finally { input.value = ""; }
        }} /></label>
      </div>} />
    {rows.length > 0 ? <div className="px-4 pt-1 pb-4"><OutcomeSummary rows={rows} /></div>
      : <p className="px-4 pb-4 text-sm text-muted-foreground">Finish a turn to see outcomes here.</p>}
    {rows.length > 0 && <p className="border-t border-border px-4 pt-3.5 text-xs font-medium text-muted-foreground">Recent turns</p>}
    {rows.slice(0, SHOWN).map((r) => <SettingRow key={r.id} label={[r.role,r.model,r.effort].filter(Boolean).join(" · ")} description={r.reason || undefined}
      control={<Select value={r.feedback || undefined} onValueChange={(v) => void rate(r.id, v)}>
        <SelectTrigger size="sm" aria-label="Rate outcome" className="min-w-36 bg-background hover:bg-row-hover max-sm:col-span-full max-sm:w-full"><SelectValue placeholder="Rate" /></SelectTrigger>
        <SelectContent align="end">{RATINGS.map((v) => <SelectItem key={v} value={v}>{v}</SelectItem>)}</SelectContent>
      </Select>}>
      <p className="text-xs text-muted-foreground">{new Date(r.at).toLocaleString()}{r.kind ? " · " + r.kind : ""} · {r.failed ? "Failed" : r.rewound ? "Rewound" : "Completed"}{r.input !== undefined ? ` · ${r.input.toLocaleString()} input` : ""}{r.cached !== undefined ? ` · ${r.cached.toLocaleString()} cached` : ""}</p>
    </SettingRow>)}
    {rows.length > SHOWN && <p className="px-4 py-3 text-xs text-muted-foreground">Showing the latest {SHOWN} of {rows.length} turns. The report has all of them.</p>}
  </SettingsSection>;
}
