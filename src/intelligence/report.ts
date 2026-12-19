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

const JSON_ESC: Record<string, string> = { "<": "\\u003c", ">": "\\u003e", "&": "\\u0026", "\u2028": "\\u2028", "\u2029": "\\u2029" };
const safeJson = (value: unknown): string => JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, (c) => JSON_ESC[c] ?? c);

export function reportHtml(rows: Observation[]): string {
  const data = safeJson(rows);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>m4code · Intelligence report</title>
<style>
:root{--bg:#f8fafc;--sf:#fff;--tx:#0f172a;--mu:#475569;--bd:#e2e8f0;--ac:#2563eb;--ok:#15803d;--okb:#dcfce7;--wn:#a16207;--wnb:#fef9c3;--er:#b91c1c;--erb:#fee2e2}
@media(prefers-color-scheme:dark){:root{--bg:#0b1120;--sf:#111827;--tx:#f1f5f9;--mu:#94a3b8;--bd:#1e293b;--ac:#60a5fa;--ok:#4ade80;--okb:#052e16;--wn:#facc15;--wnb:#422006;--er:#f87171;--erb:#450a0a}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--tx);font:14px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
main{max-width:1320px;margin:0 auto;padding:24px 16px 40px}
header{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:baseline;gap:8px;margin-bottom:18px}
h1{margin:0;font-size:1.35rem;letter-spacing:-.01em}
.meta{color:var(--mu);font-size:.875rem}
.filters{display:flex;flex-wrap:wrap;gap:12px;align-items:end;background:var(--sf);border:1px solid var(--bd);border-radius:12px;padding:12px 14px;margin-bottom:16px}
.field{display:flex;flex-direction:column;gap:4px;min-width:160px;flex:1 1 160px}
.field label{font-size:.75rem;font-weight:600;color:var(--mu);text-transform:uppercase;letter-spacing:.04em}
select,button{font:inherit;color:var(--tx);background:var(--bg);border:1px solid var(--bd);border-radius:8px;padding:7px 10px}
button{cursor:pointer;font-weight:600;background:var(--sf)}
select:focus-visible,button:focus-visible,.tw:focus-visible{outline:2px solid var(--ac);outline-offset:2px}
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:12px;margin-bottom:18px}
.kpi{background:var(--sf);border:1px solid var(--bd);border-radius:12px;padding:12px 14px}
.kpi-l{font-size:.75rem;color:var(--mu);text-transform:uppercase;letter-spacing:.04em;font-weight:600}
.kpi-v{font-size:1.25rem;font-weight:700;font-variant-numeric:tabular-nums;margin-top:2px}
.kpi-s{font-size:.78rem;color:var(--mu);margin-top:2px}
.tw{overflow-x:auto;background:var(--sf);border:1px solid var(--bd);border-radius:12px}
table{width:100%;border-collapse:collapse;min-width:980px}
th,td{padding:10px 12px;text-align:left;border-bottom:1px solid var(--bd);vertical-align:top}
th{font-size:.75rem;text-transform:uppercase;letter-spacing:.04em;color:var(--mu);background:var(--sf);position:sticky;top:0}
tr:last-child td{border-bottom:0}
tbody tr:hover{background:color-mix(in srgb,var(--ac) 5%,transparent)}
.num{font-variant-numeric:tabular-nums;white-space:nowrap}
.grp{font-weight:600}.sub{display:block;font-size:.78rem;color:var(--mu);font-weight:400}
.tag{display:inline-block;padding:2px 8px;border-radius:999px;font-size:.75rem;font-weight:600;white-space:nowrap}
.ok{background:var(--okb);color:var(--ok)}.wn{background:var(--wnb);color:var(--wn)}.er{background:var(--erb);color:var(--er)}.mu{background:var(--bd);color:var(--mu)}
.empty{text-align:center;color:var(--mu);padding:28px}
</style>
</head>
<body>
<main>
  <header>
    <h1>m4code · Intelligence report</h1>
    <div id="meta" class="meta" aria-live="polite"></div>
  </header>
  <section class="filters" aria-label="Filters">
    <div class="field"><label for="f-role">Role</label><select id="f-role"><option value="">All roles</option></select></div>
    <div class="field"><label for="f-model">Model</label><select id="f-model"><option value="">All models</option></select></div>
    <div class="field"><label for="f-effort">Effort</label><select id="f-effort"><option value="">All efforts</option></select></div>
    <button id="f-reset" type="button">Reset</button>
  </section>
  <section id="kpis" class="kpis" aria-label="Summary"></section>
  <section class="tw" tabindex="0" role="region" aria-label="Grouped outcomes">
    <table>
      <thead><tr>
        <th scope="col">Group</th><th scope="col">Runs</th><th scope="col">Failures</th><th scope="col">Feedback</th>
        <th scope="col">Cache</th><th scope="col">Quota (pp)</th><th scope="col">Forecast (pp)</th>
        <th scope="col">Explanations</th><th scope="col">Confidence</th><th scope="col">Recommendation</th>
      </tr></thead>
      <tbody id="tbody"></tbody>
    </table>
  </section>
</main>
<script>
(()=>{
  const DATA=${data};
  const esc=s=>String(s??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
  const num=v=>typeof v==="number"&&Number.isFinite(v);
  const pct=(a,b)=>b>0?(a/b*100).toFixed(1)+"%":"—";
  const top=(xs,lim=2)=>{const m=new Map();for(const x of xs){const t=typeof x==="string"?x.trim():"";if(t)m.set(t,(m.get(t)||0)+1);}const a=[...m.entries()].sort((x,y)=>y[1]-x[1]);return a.length?a.slice(0,lim).map(([k,v])=>k+" ("+v+")").join(", ")+(a.length>lim?" +"+(a.length-lim):""):"—";};
  const el=id=>document.getElementById(id);
  const fills=(id,key)=>{const s=el(id),vals=[...new Set(DATA.map(r=>r[key]).filter(Boolean))].sort();for(const v of vals)s.append(new Option(v,v));};
  fills("f-role","role");fills("f-model","model");fills("f-effort","effort");
  const render=()=>{
    const fr=el("f-role").value,fm=el("f-model").value,fe=el("f-effort").value;
    const rows=DATA.filter(r=>(!fr||r.role===fr)&&(!fm||r.model===fm)&&(!fe||r.effort===fe));
    const groups=new Map();
    for(const r of rows){const k=[r.role,r.harness,r.model,r.effort].join("\\u0000");(groups.get(k)||groups.set(k,[]).get(k)).push(r);}
    const gl=[...groups.values()].sort((a,b)=>b.length-a.length||a[0].role.localeCompare(b[0].role));
    el("meta").textContent="Showing "+rows.length+" of "+DATA.length+" observations across "+gl.length+" group"+(gl.length===1?"":"s");
    let fails=0,fb=0,inp=0,cac=0,qSum=0,qN=0,fSum=0,fN=0,dSum=0,dN=0;
    for(const r of rows){
      if(r.failed||r.rewound)fails++;
      if(typeof r.feedback==="string"&&r.feedback.trim())fb++;
      if(num(r.input)&&num(r.cached)){inp+=r.input;cac+=r.cached;}
      if(num(r.quota)){qSum+=r.quota;qN++;}
      if(num(r.forecast)){fSum+=r.forecast;fN++;}
      if(num(r.durationMs)){dSum+=r.durationMs;dN++;}
    }
    const kpi=(l,v,s)=>'<div class="kpi"><div class="kpi-l">'+esc(l)+'</div><div class="kpi-v">'+esc(v)+'</div><div class="kpi-s">'+esc(s)+'</div></div>';
    el("kpis").innerHTML=[
      kpi("Observations",String(rows.length),gl.length+" grouped configs"),
      kpi("Failures",pct(fails,rows.length),fails+" of "+rows.length+" failed"),
      kpi("Cache Hit",pct(cac,inp),inp>0?cac.toLocaleString()+" / "+inp.toLocaleString()+" tok":"No token cache data"),
      kpi("Quota readings",String(qN),qN?"See each configuration below":"No quota data"),
      kpi("Forecast (pp)",fN?(fSum/fN).toFixed(1)+" pp":"—",fN?"Avg across n="+fN:"No forecast data"),
      kpi("Feedback",String(fb),dN?"Avg duration "+Math.round(dSum/dN)+" ms":"No duration data")
    ].join("");
    if(!gl.length){el("tbody").innerHTML='<tr><td colspan="10" class="empty">No observations match the current filters.</td></tr>';return;}
    el("tbody").innerHTML=gl.map(g=>{
      const h=g[0],n=g.length;
      let gf=0,gi=0,gc=0,gq=0,gqn=0,gfc=0,gfcn=0,gd=0,gdn=0;
      for(const r of g){
        if(r.failed||r.rewound)gf++;
        if(num(r.input)&&num(r.cached)){gi+=r.input;gc+=r.cached;}
        if(num(r.quota)){gq+=r.quota;gqn++;}
        if(num(r.forecast)){gfc+=r.forecast;gfcn++;}
        if(num(r.quota)&&num(r.forecast)){gd+=r.quota-r.forecast;gdn++;}
      }
      const frate=gf/n,delta=gdn?gd/gdn:null;
      const [conf,cls]=n>=20?["High","ok"]:n>=5?["Medium","wn"]:["Low","mu"];
      const rec=n<5?"Collect more runs before deciding":frate>=.25?"Investigate failures or adjust effort/model":delta!==null&&delta>5?"Quota exceeds forecast by >5 pp; review effort":gf===0?"Reliable so far; keep configuration":"Monitor failure rate and feedback";
      const qTxt=gqn?gq.toFixed(1)+" pp (avg "+(gq/gqn).toFixed(1)+")":"—";
      const fTxt=gfcn?"avg "+(gfc/gfcn).toFixed(1)+" pp"+(delta!==null?" (Δ "+(delta>=0?"+":"")+delta.toFixed(1)+")":""):"—";
      return '<tr><td><span class="grp">'+esc(h.role)+'</span><span class="sub">'+esc(h.harness)+" · "+esc(h.model)+" · "+esc(h.effort)+'</span></td>'
        +'<td class="num">'+n+'</td>'
        +'<td class="num"><span class="tag '+(gf?"er":"ok")+'">'+gf+" ("+pct(gf,n)+')</span></td>'
        +'<td>'+esc(top(g.map(r=>r.feedback)))+'</td>'
        +'<td class="num">'+esc(pct(gc,gi))+'</td>'
        +'<td class="num">'+esc(qTxt)+'</td>'
        +'<td class="num">'+esc(fTxt)+'</td>'
        +'<td>'+esc(top(g.map(r=>r.reason),3))+'</td>'
        +'<td><span class="tag '+cls+'">'+conf+" (n="+n+')</span></td>'
        +'<td>'+esc(rec)+'</td></tr>';
    }).join("");
  };
  ["f-role","f-model","f-effort"].forEach(id=>el(id).addEventListener("change",render));
  el("f-reset").addEventListener("click",()=>{el("f-role").value="";el("f-model").value="";el("f-effort").value="";render();});
  render();
})();
</script>
</body>
</html>`;
}
