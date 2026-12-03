import { useState } from 'preact/hooks'
import { useQuery } from '@tanstack/preact-query'
import { Link } from 'wouter-preact'
import { ChevronRight, CornerDownRight, GitBranch, GitPullRequestArrow, Download } from 'lucide-preact'
import { api } from './api'
import type { Command, Session, Worktree } from './types'
export type Act = (command: Command) => Promise<boolean>
const labels: Record<string, string> = { 'read-only': 'Read-only', auto: 'Auto', 'full-access': 'Full access' }
export function Controls({ session, act, disabled, jump }: { session: Session; act: Act; disabled: boolean; jump: (row: number) => void }) {
  const c = session.controls
  const [newTree, setNewTree] = useState('')
  const [gitConfirm, setGitConfirm] = useState<'commit_push' | 'pull' | null>(null)
  const [handoff, setHandoff] = useState<Session['controls']['models'][number] | null>(null)
  const provider = (id: string | null) => id?.split(':')[0]
  const trees = useQuery({ queryKey: ['worktrees', session.id, session.cwd], queryFn: () => api<{ worktrees: Worktree[] }>(`/sessions/${session.id}/worktrees`), enabled: session.git_available })
  return <div class="controls">
    <section><div class="section-label">Session</div><div class="path">{session.cwd}</div>{session.branch && <p class="branch"><GitBranch size={12} />{session.branch}</p>}
      <label>Model<select value={c.model || ''} disabled={disabled || c.loading || c.permission_pending} onChange={e => {
        const model = e.currentTarget.value
        // Another coding agent takes over the conversation and starts working at once, so ask first.
        if (provider(model) !== provider(c.model)) { e.currentTarget.value = c.model || ''; setHandoff(c.models.find(m => m.id === model) || null) }
        else void act({ kind: 'model', model, effort: null })
      }}>
        {!c.model && <option value="">Agent default</option>}{c.models.map(m => <option key={m.id} value={m.id} disabled={!!m.refusal}>{m.name} · {m.provider}{m.refusal ? ' · unavailable' : ''}</option>)}
      </select></label>
      {handoff && <div class="notice-box"><span>Hand this conversation to {handoff.name} · {handoff.provider}? It reads the conversation so far and carries on working right away.</span><div class="button-row"><button class="primary" disabled={disabled} onClick={() => { const model = handoff.id; setHandoff(null); void act({ kind: 'model', model, effort: null }) }}>Hand over</button><button onClick={() => setHandoff(null)} class="ghost">Cancel</button></div></div>}
      {!!c.efforts.length && <label>Effort<select value={c.effort || ''} disabled={disabled || !c.model || c.options_pending} onChange={e => void act({ kind: 'model', model: c.model!, effort: e.currentTarget.value })}>
        {c.efforts.map(([value, name]) => <option key={value} value={value}>{name}</option>)}
      </select></label>}
      <label>Permissions<select value={c.permission || ''} disabled={disabled || !c.idle || c.permission_pending} onChange={e => void act({ kind: 'permission', permission: e.currentTarget.value })}>
        {!c.permission && <option value="">Unavailable</option>}{c.permissions.map(p => <option key={p} value={p}>{labels[p] || p}</option>)}
      </select></label>
      {!c.idle && <p class="hint">Permission and worktree changes are available when the session is idle.</p>}
      {(c.permission_pending || c.options_pending) && <p role="status">Applying session options…</p>}
    </section>
    {session.git_available && <section><div class="section-label">Worktree</div>
      {trees.error && <p class="error">{trees.error.message}</p>}
      <label>Switch checkout<select value={trees.data?.worktrees.find(t => t.current)?.target || ''} disabled={disabled || !c.idle || !trees.data} onChange={e => void act({ kind: 'worktree', target: e.currentTarget.value, create: false })}>
        <option value="" disabled>Choose a worktree</option>{trees.data?.worktrees.map(t => <option value={t.target} key={t.target}>{t.name || t.target}{t.branch ? ` · ${t.branch}` : ''}</option>)}
      </select></label>
      <form onSubmit={e => { e.preventDefault(); void act({ kind: 'worktree', target: newTree.trim(), create: true }).then(ok => { if (ok) setNewTree('') }) }}>
        <label>New worktree<input value={newTree} maxLength={100} placeholder="Worktree name" onInput={e => setNewTree(e.currentTarget.value)} disabled={disabled || !c.idle} /></label>
        <button class="secondary-button" disabled={disabled || !c.idle || !newTree.trim()}>Create & switch</button><p class="hint">Creates a worktree from the main checkout and restarts this session there.</p>
      </form>
    </section>}
    <section><div class="section-label">Status</div>
      {c.context ? <div class="context"><div class="split"><span class="label-small">Context</span><span>{Math.round(c.context[0] / c.context[1] * 100)}%</span></div><div class="track"><div class="fill" style={{ width: `${Math.min(100, c.context[0] / c.context[1] * 100)}%` }} /></div><div class="split faint small"><span>{Math.round(c.context[0] / 1000)}k of {Math.round(c.context[1] / 1000)}k tokens</span></div></div> : <p class="muted">Context usage unavailable</p>}
      {c.cache && <p class="row-text"><span class="muted">Prompt cache</span>{c.cache}</p>}
      <p class="row-text"><span class="muted">Compaction</span>{c.compaction}</p>
      <label>Auto-compact<select value={session.auto_compact === null ? 'global' : String(session.auto_compact)} disabled={disabled || !c.compact_supported} onChange={e => void act({ kind: 'auto_compact', enabled: e.currentTarget.value === 'global' ? null : e.currentTarget.value === 'true' })}>
        <option value="global">Use global setting ({session.auto_compact_effective ? 'on' : 'off'})</option><option value="true">On</option><option value="false">Off</option>
      </select></label>
      {session.precompute_compact !== null && <label class="check"><input type="checkbox" checked={session.precompute_compact} disabled={disabled} onChange={e => void act({ kind: 'precompute_compact', enabled: e.currentTarget.checked })} />Background compaction</label>}
      {c.background_work && <p>Background work is still running.</p>}
      {!!c.plan.length && <details><summary>Agent plan</summary><ul>{c.plan.map((p, i) => <li key={i}>{p.status === 'completed' ? '✓ ' : ''}{p.text}</li>)}</ul></details>}
    </section>
    <section><div class="section-label">Actions</div>
      <button class="action-row" disabled={disabled || !c.idle || !!c.continue_refusal} title={c.continue_refusal || ''} onClick={() => void act({ kind: 'continue_fresh' })}><CornerDownRight size={14} />Continue in fresh session</button>
      {c.continue_refusal && <p class="hint">{c.continue_refusal}</p>}
      {session.git_available && <><button class="action-row" disabled={disabled || session.git_busy} onClick={() => setGitConfirm('commit_push')}><GitPullRequestArrow size={14} />Commit & push</button><button class="action-row" disabled={disabled || session.git_busy} onClick={() => setGitConfirm('pull')}><Download size={14} />Pull</button></>}
      {gitConfirm && <div class="notice-box"><span>{gitConfirm === 'pull' ? 'Pull into' : 'Commit all changes and push from'} this checkout?</span><span class="path">{session.cwd}</span><div class="button-row"><button class="primary" disabled={disabled} onClick={() => { const kind = gitConfirm; setGitConfirm(null); void act({ kind }) }}>Confirm</button><button class="ghost" onClick={() => setGitConfirm(null)}>Cancel</button></div></div>}
    </section>
    {!!session.outline.length && <section><div class="section-label">Outline <span class="count">{session.outline.length}</span></div>{[...session.outline].reverse().map(o => <button class="outline-row" key={o.row} onClick={() => jump(o.row)}><span class="faint">#{o.turn}</span><span class="outline-text">{o.preview}</span></button>)}</section>}
    {!!session.children.length && <section><div class="section-label">Subagents</div>{session.children.map(s => <Link class="linked" href={`/session/${s.id}`} key={s.id}><span class="outline-text">{s.title}</span><span class="linked-meta"><span class="muted">{s.status}</span><ChevronRight size={13} class="session-chevron" aria-hidden="true" /></span></Link>)}</section>}
    {!!session.links.length && <section><div class="section-label">Linked sessions</div>{session.links.map(s => <Link class="linked" href={`/session/${s.id}`} key={s.id}><span class="outline-text">{s.title}</span><ChevronRight size={13} class="session-chevron" aria-hidden="true" /></Link>)}</section>}
  </div>
}
