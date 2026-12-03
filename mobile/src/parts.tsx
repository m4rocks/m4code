// Pieces drawn like their desktop counterparts in src/thread/render.rs and src/panels/sidebar.rs.
import { useState } from 'preact/hooks'
import { Braces, ChevronDown, ChevronRight, Circle, CircleCheck, CircleDot, CircleDotDashed, CircleX, Clock, FileText, Link as LinkIcon, LoaderCircle, Pencil, Search, Terminal } from 'lucide-preact'
import { api } from './api'
import { Markdown } from './markdown'
import type { Entry, Session } from './types'

/** A provider logo, drawn in the current text colour like the desktop's. */
export function Logo({ harness, size = 13 }: { harness: string | null | undefined; size?: number }) {
  if (!harness) return null
  return <span class={`logo logo-${harness}`} style={{ width: size, height: size }} aria-hidden="true" />
}

/** The sidebar's session status mark. */
export function StatusIcon({ state }: { state: string }) {
  if (state === 'working' || state === 'reconnecting') return <LoaderCircle size={13} class="spin busy" aria-label={state} />
  if (state === 'waiting') return <CircleDot size={13} class="warning" aria-label="waiting" />
  if (state === 'failed') return <CircleX size={13} class="destructive" aria-label="failed" />
  return <Circle size={13} class="faint" aria-label="idle" />
}

const toolIcons: Record<string, typeof Terminal> = { execute: Terminal, read: FileText, edit: Pencil, delete: Pencil, move: Pencil, search: Search, fetch: LinkIcon, think: Clock }

/** What a run's line says it holds, as on the desktop. */
export function runLabel(thoughts: number, calls: number) {
  const tools = calls === 0 ? null : calls === 1 ? '1 tool call' : `${calls} tool calls`
  return tools ? thoughts ? `Thought, ${tools}` : tools : 'Thought'
}

function Detail({ entry, session }: { entry: Entry; session: Session }) {
  const [detail, setDetail] = useState<Entry | null>(null)
  const [error, setError] = useState('')
  const shown = detail || entry
  return <>
    {entry.kind === 'thought' ? <div class="thought-text"><Markdown text={shown.text} /></div> : shown.text && <pre class="tool-output">{shown.text}</pre>}
    {entry.has_more && !detail && <button class="link-button" onClick={async () => {
      try { setDetail(await api(`/sessions/${session.id}/entries/${entry.index}?generation=${encodeURIComponent(session.controls.generation)}`)) } catch (e) { setError((e as Error).message) }
    }}>Load full output</button>}
    {error && <p class="error">{error}</p>}
  </>
}

function Step({ entry, session }: { entry: Entry; session: Session }) {
  const [open, setOpen] = useState(false)
  const failed = entry.status === 'failed'
  const running = entry.status === 'running' || entry.status === 'pending'
  const Icon = entry.kind === 'thought' ? CircleCheck : failed ? CircleX : running ? CircleDotDashed : toolIcons[entry.tool_kind || ''] || Braces
  const title = entry.kind === 'thought' ? 'Thought' : entry.title || 'Tool call'
  const expandable = !!entry.text
  return <div class={`step ${failed ? 'failed' : ''}`} id={`entry-${entry.index}`}>
    <button class="step-line" aria-expanded={expandable ? open : undefined} disabled={!expandable} onClick={() => setOpen(!open)}>
      <Icon size={13} class={running ? 'spin-slow' : ''} /><span class="step-title">{title}</span>
      {failed && <span class="badge danger">Failed</span>}{running && <span class="badge">Running</span>}
      {expandable && (open ? <ChevronDown size={12} /> : <ChevronRight size={12} />)}
    </button>
    {open && <div class="step-body"><Detail entry={entry} session={session} /></div>}
  </div>
}

/** A run of thoughts and tool calls, folded into one line like the desktop's chain of thought. */
export function Run({ entries, session, live }: { entries: Entry[]; session: Session; live: boolean }) {
  const [open, setOpen] = useState(live)
  const thoughts = entries.filter(e => e.kind === 'thought').length
  const busy = live && entries.some(e => e.status === 'running' || e.status === 'pending')
  return <div class="run">
    <button class="run-line" aria-expanded={open} onClick={() => setOpen(!open)}>
      {busy ? <LoaderCircle size={13} class="spin busy" /> : <CircleCheck size={13} />}
      <span class="run-title">{runLabel(thoughts, entries.length - thoughts)}</span>
      <span class="badge">{entries.length} {entries.length === 1 ? 'step' : 'steps'}</span>
      {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
    </button>
    {open && <div class="run-steps">{entries.map(e => <Step key={e.index} entry={e} session={session} />)}</div>}
  </div>
}
