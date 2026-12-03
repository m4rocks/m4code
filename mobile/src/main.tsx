import { render } from 'preact'
import { useEffect, useRef, useState } from 'preact/hooks'
import { QueryClient, QueryClientProvider, useQuery, useQueryClient } from '@tanstack/preact-query'
import { Router, Route, Switch, Link } from 'wouter-preact'
import { useHashLocation } from 'wouter-preact/use-hash-location'
import * as Dialog from '@radix-ui/react-dialog'
import { ArrowUp, Bell, Check, ChevronDown, ChevronLeft, ChevronRight, Lock, MessageSquare, PanelRight, QrCode, RotateCw, Square, WifiOff, X } from 'lucide-preact'
import jsQR from 'jsqr'
import { ApiError, api, readStorage, useLive, writeStorage } from './api'
import { defaultDeviceName, extractPairToken, takeHashPairToken } from './pair'
import { AgentMarkdown, Markdown } from './markdown'
import { Controls, type Act } from './controls'
import { Logo, Run, StatusIcon } from './parts'
import type { Command, Entry, Info, Mutation, Operation, Question, Session, SessionSummary } from './types'
import './style.css'

const client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: true }, mutations: { retry: false } } })
const permissions: Record<string, string> = { 'read-only': 'Read-only', auto: 'Auto', 'full-access': 'Full access' }
function isStandalone() {
  return Boolean((navigator as Navigator & { standalone?: boolean }).standalone || window.matchMedia?.('(display-mode: standalone)').matches)
}
function isIos() {
  return /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
}
/** Keep iOS visual viewport, status bar color, app badge and SW navigation feeling native. */
function useNativeEnvironment() {
  useEffect(() => {
    const root = document.documentElement
    const bg = getComputedStyle(root).getPropertyValue('--window').trim()
    if (bg) document.querySelector('meta[name="theme-color"]')?.setAttribute('content', bg)
    const clearBadge = () => { void (navigator as Navigator & { clearAppBadge?: () => Promise<void> }).clearAppBadge?.().catch(() => {}) }
    clearBadge()
    const onVisible = () => { if (document.visibilityState === 'visible') clearBadge() }
    document.addEventListener('visibilitychange', onVisible)
    const vv = window.visualViewport
    const syncViewport = () => {
      if (!vv) return
      root.style.setProperty('--vvh', `${Math.round(vv.height)}px`)
      root.style.setProperty('--vvo', `${Math.round(vv.offsetTop)}px`)
      const open = window.innerHeight - vv.height > 120
      if (open) root.dataset.keyboard = 'open'
      else delete root.dataset.keyboard
      if (window.scrollY !== 0) window.scrollTo(0, 0)
    }
    syncViewport()
    vv?.addEventListener('resize', syncViewport)
    vv?.addEventListener('scroll', syncViewport)
    const onMessage = (event: MessageEvent) => {
      if (event.data?.type === 'NAVIGATE' && typeof event.data.hash === 'string') location.hash = event.data.hash
    }
    navigator.serviceWorker?.addEventListener('message', onMessage)
    return () => {
      document.removeEventListener('visibilitychange', onVisible)
      vv?.removeEventListener('resize', syncViewport)
      vv?.removeEventListener('scroll', syncViewport)
      navigator.serviceWorker?.removeEventListener('message', onMessage)
    }
  }, [])
}
function useSwipeClose(onClose: () => void) {
  const start = useRef<{ x: number; y: number; t: number } | null>(null)
  return {
    onTouchStart: (e: TouchEvent) => {
      if (e.touches.length !== 1) return
      const target = e.target as Element | null
      if (target?.closest('input, textarea, select, pre, table')) return
      start.current = { x: e.touches[0].clientX, y: e.touches[0].clientY, t: Date.now() }
    },
    onTouchEnd: (e: TouchEvent) => {
      const s = start.current; start.current = null
      if (!s || !e.changedTouches.length) return
      const dx = e.changedTouches[0].clientX - s.x
      const dy = Math.abs(e.changedTouches[0].clientY - s.y)
      if (dx > 80 && dx > dy * 1.8 && Date.now() - s.t < 500) onClose()
    },
    onTouchCancel: () => { start.current = null },
  }
}
function Pair({ refresh }: { refresh: () => void }) {
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [starting, setStarting] = useState(false)
  const [scanning, setScanning] = useState(false)
  const videoRef = useRef<HTMLVideoElement>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const frameRef = useRef<number>(0)
  const pairingRef = useRef(false)
  const mountedRef = useRef(true)

  const stopScan = () => {
    if (frameRef.current) { cancelAnimationFrame(frameRef.current); frameRef.current = 0 }
    streamRef.current?.getTracks().forEach(t => t.stop())
    streamRef.current = null
    if (videoRef.current) videoRef.current.srcObject = null
    setScanning(false)
  }

  const pairWithToken = async (token: string) => {
    if (pairingRef.current) return
    pairingRef.current = true
    stopScan()
    setBusy(true); setError('')
    try {
      await api('/pair', { code: token, name: defaultDeviceName() })
      refresh()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      pairingRef.current = false
      if (mountedRef.current) setBusy(false)
    }
  }

  useEffect(() => {
    mountedRef.current = true
    const consumeHash = () => {
      const token = takeHashPairToken()
      if (token) void pairWithToken(token)
    }
    const onHidden = () => { if (document.visibilityState === 'hidden') stopScan() }
    consumeHash()
    window.addEventListener('hashchange', consumeHash)
    document.addEventListener('visibilitychange', onHidden)
    return () => {
      mountedRef.current = false
      window.removeEventListener('hashchange', consumeHash)
      document.removeEventListener('visibilitychange', onHidden)
      stopScan()
    }
  }, [])

  const startScan = async () => {
    if (starting || scanning || pairingRef.current) return
    setError('')
    if (!navigator.mediaDevices?.getUserMedia) {
      setError("Camera access is unavailable here. Scan the QR code with your phone's Camera app instead.")
      return
    }
    setStarting(true)
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false })
      if (!mountedRef.current || pairingRef.current) {
        stream.getTracks().forEach(t => t.stop())
        return
      }
      stream.getVideoTracks()[0]?.addEventListener('ended', stopScan)
      streamRef.current = stream
      setScanning(true)
      requestAnimationFrame(() => {
        const video = videoRef.current
        if (!video || !streamRef.current) {
          stopScan()
          if (mountedRef.current) setError("Could not start the camera preview. Try again or scan with your phone's Camera app.")
          return
        }
        video.srcObject = stream
        void video.play().catch(() => {
          stopScan()
          if (mountedRef.current) setError("Could not start the camera preview. Try again or scan with your phone's Camera app.")
        })
        const canvas = document.createElement('canvas')
        const ctx = canvas.getContext('2d', { willReadFrequently: true })
        let lastScan = 0
        const tick = (now: number) => {
          if (!streamRef.current) return
          if (ctx && video.readyState >= video.HAVE_CURRENT_DATA && video.videoWidth > 0 && now - lastScan >= 160) {
            lastScan = now
            const scale = Math.min(1, 640 / Math.max(video.videoWidth, video.videoHeight))
            canvas.width = Math.max(1, Math.round(video.videoWidth * scale))
            canvas.height = Math.max(1, Math.round(video.videoHeight * scale))
            ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
            const frame = ctx.getImageData(0, 0, canvas.width, canvas.height)
            const decoded = jsQR(frame.data, frame.width, frame.height, { inversionAttempts: 'dontInvert' })
            if (decoded?.data) {
              const parsed = extractPairToken(decoded.data, location.origin)
              if ('token' in parsed) { void pairWithToken(parsed.token); return }
              setError(parsed.error)
            }
          }
          frameRef.current = requestAnimationFrame(tick)
        }
        frameRef.current = requestAnimationFrame(tick)
      })
    } catch {
      stopScan()
      if (mountedRef.current) setError("Could not open the camera. Allow camera access or scan the QR code with your phone's Camera app.")
    } finally {
      if (mountedRef.current) setStarting(false)
    }
  }

  return <main class="welcome"><div class="welcome-card">
    <span class="logo logo-m4code brand-mark" aria-hidden="true" />
    <h1>Pair this phone</h1>
    <p class="muted">In m4code on your computer, open Settings → Remote access and show a QR code.</p>
    {scanning && <div class="scanner">
      <video ref={videoRef} playsInline muted aria-label="QR code camera" />
      <div class="scanner-frame" aria-hidden="true" />
    </div>}
    {error && <p class="error" role="alert">{error}</p>}
    {scanning
      ? <button type="button" class="ghost" onClick={stopScan}>Cancel</button>
      : <button type="button" class="primary" disabled={busy || starting} onClick={() => void startScan()}><QrCode size={15} />{busy ? 'Pairing…' : starting ? 'Opening camera…' : 'Scan QR code'}</button>}
    {!isStandalone() && <p class="install-hint">On iPhone, add this page to your Home Screen first (Share → Add to Home Screen), then open the installed app to scan.</p>}
  </div></main>
}
function Sessions() {
  const live = useLive()
  const sessions = useQuery({ queryKey: ['sessions'], queryFn: () => api<{ epoch: string; sessions: SessionSummary[] }>('/sessions') })
  const list = sessions.data?.sessions || []
  const listRef = useRef<HTMLElement>(null)
  if (live.offline) return <Offline retry={() => { live.retry(); void sessions.refetch() }} />
  return <div class="shell"><header class="titlebar" onClick={() => listRef.current?.scrollTo({ top: 0, behavior: 'smooth' })}><span class="logo logo-m4code" aria-hidden="true" /><h1>Sessions</h1>{sessions.data && <span class="faint">{list.length} open</span>}</header>
    <main class="panel sessions" ref={listRef}>
      {!live.connected && <Connection />}{sessions.error && <p class="notice-box error" role="alert">{sessions.error.message}</p>}
      {sessions.isPending && <p class="muted pad">Connecting to your computer…</p>}
      {sessions.data?.sessions.length === 0 && <div class="empty"><MessageSquare size={22} /><p>No open sessions</p><p class="faint">Start one in m4code on your computer and it shows up here.</p></div>}
      {!!list.length && <div class="section-label">Open sessions</div>}
      {list.map(s => <Link class="session-row" href={`/session/${s.id}`} key={s.id}>
        <StatusIcon state={s.status} />
        <span class="session-main"><span class="session-meta"><Logo harness={s.harness} size={11} /><span class="ellipsis">{s.project || 'No project'}{s.parent ? ' · subagent' : ''}</span></span><span class="session-title">{s.title}</span></span>
        <ChevronRight size={14} class="session-chevron" aria-hidden="true" />
      </Link>)}
    </main></div>
}
function Connection() { return <div class="notice-box warning connection" role="status"><LoaderSmall /><span>Reconnecting to your computer…</span></div> }
/** Shown when the computer has not answered for a while: what to check, and a way to try again. Drafts stay on the phone. */
function Offline({ retry, error }: { retry: () => void; error?: string }) {
  const [trying, setTrying] = useState(false)
  const latest = useRef(retry)
  latest.current = retry
  useEffect(() => { const timer = window.setInterval(() => latest.current(), 10000); return () => clearInterval(timer) }, [])
  return <main class="welcome"><div class="welcome-card offline">
    <span class="offline-icon"><WifiOff size={20} /></span>
    <h1>Can't reach your computer</h1>
    <p class="muted">{error || 'Your phone can\'t connect to m4code right now. It keeps trying in the background.'}</p>
    <ul class="checklist"><li>m4code is open on your computer, and the computer is awake</li><li>Remote access is on in m4code Settings</li><li>Tailscale is connected on this phone</li></ul>
    <button class="primary" disabled={trying} onClick={async () => { setTrying(true); try { retry() } finally { setTimeout(() => setTrying(false), 1500) } }}><RotateCw size={14} class={trying ? 'spin' : ''} />{trying ? 'Trying…' : 'Try again'}</button>
    <p class="hint">Your drafts are saved on this phone.</p>
  </div></main>
}
function QuestionCard({ question, act, disabled }: { question: Question; act: Act; disabled: boolean }) {
  const [selected, setSelected] = useState<string[]>([])
  const [text, setText] = useState('')
  return <section class="question"><div class="question-title"><Markdown text={question.title} /></div><form onSubmit={e => { e.preventDefault(); void act({ kind: 'answer', question_id: question.id, options: selected, text: text.trim() || null, decline: false }) }}>
    {question.options.map((o, i) => <label class={`option ${selected.includes(o.id) ? 'chosen' : ''}`} key={o.id}><input type={question.multi_select ? 'checkbox' : 'radio'} name={question.id} checked={selected.includes(o.id)} disabled={disabled} onChange={() => setSelected(question.multi_select ? selected.includes(o.id) ? selected.filter(id => id !== o.id) : [...selected, o.id] : [o.id])} /><span class="option-key">{i + 1}</span><span class="option-text">{o.name}{o.description && <small>{o.description}</small>}</span></label>)}
    {question.takes_text && <textarea class="own-answer" aria-label="Your answer" value={text} onInput={e => setText(e.currentTarget.value)} disabled={disabled} rows={1} placeholder="Or type your own answer" />}
    <div class="button-row end"><button type="button" class="ghost" disabled={disabled} onClick={() => void act({ kind: 'answer', question_id: question.id, options: [], text: null, decline: true })}>Decline</button><button class="primary" disabled={disabled || (!selected.length && !text.trim())}>Submit answer</button></div>
  </form></section>
}
function Message({ entry, session, send, disabled }: { entry: Entry; session: Session; send: (text: string) => Promise<boolean>; disabled: boolean }) {
  const [detail, setDetail] = useState<Entry | null>(null)
  const [error, setError] = useState('')
  if (entry.kind === 'workspace') return <div id={`entry-${entry.index}`} class="notice-box">Moved to {entry.text}</div>
  if (entry.kind === 'notice' || entry.kind === 'error') return <div id={`entry-${entry.index}`} class={`notice-box ${entry.kind === 'error' ? 'error' : ''}`}><Markdown text={entry.text} /></div>
  const shown = detail || entry
  return <div id={`entry-${entry.index}`} class={entry.kind === 'user' ? 'user-bubble' : 'agent-text'}>
    {entry.kind === 'agent' && session.controls.inline_visuals
      ? <AgentMarkdown text={shown.text} send={send} disabled={disabled} />
      : <Markdown text={shown.text} />}
    {shown.has_more && (detail || entry.kind !== 'agent'
      ? <p class="faint small">Message shortened on the phone.</p>
      : <button class="link-button" onClick={async () => {
        try {
          setDetail(await api<Entry>(`/sessions/${session.id}/entries/${entry.index}?generation=${encodeURIComponent(session.controls.generation)}`))
          setError('')
        } catch (e) { setError((e as Error).message) }
      }}>Load full message</button>)}
    {error && <p class="error" role="alert">{error}</p>}
  </div>
}
/** Consecutive thoughts and tool calls fold into one run, as on the desktop. */
function group(entries: Entry[]) {
  const out: (Entry | Entry[])[] = []
  for (const e of entries) {
    const step = e.kind === 'tool' || e.kind === 'thought'
    const last = out[out.length - 1]
    if (step && Array.isArray(last)) last.push(e); else out.push(step ? [e] : e)
  }
  return out
}
function Chat({ id }: { id: string }) {
  const query = useQueryClient()
  const live = useLive(id)
  const connected = live.connected
  const sessionQuery = useQuery({ queryKey: ['session', id], queryFn: () => api<Session>(`/sessions/${id}`) })
  const session = sessionQuery.data
  const [draft, setDraft] = useState(() => readStorage(`draft:${id}`))
  const [steer, setSteer] = useState(false)
  const [sending, setSending] = useState(false)
  const [error, setError] = useState('')
  const [operationId, setOperationId] = useState('')
  const [uncertain, setUncertain] = useState<Mutation | null>(null)
  const [older, setOlder] = useState<Entry[]>([])
  const [before, setBefore] = useState<number | null>(null)
  const [controls, setControls] = useState(false)
  const [tail, setTail] = useState(true)
  const [showQueue, setShowQueue] = useState(false)
  const scroll = useRef<HTMLDivElement>(null)
  const bottom = useRef<HTMLDivElement>(null)
  const composerRef = useRef<HTMLTextAreaElement>(null)
  const edgeSwipe = useRef<{ x: number; y: number; t: number } | null>(null)
  const dragStartY = useRef<number | null>(null)
  const controlsSwipe = useSwipeClose(() => setControls(false))
  const operation = useQuery({ queryKey: ['operation', operationId], queryFn: () => api<Operation>(`/operations/${encodeURIComponent(operationId)}`), enabled: !!operationId, refetchInterval: q => ['running'].includes(q.state.data?.state || '') ? 1000 : false })
  const op = operation.data
  const busy = sending || op?.state === 'running' || op?.state === 'needs_confirmation'
  const setAndSaveDraft = (next: string | ((current: string) => string)) => setDraft(current => {
    const value = typeof next === 'function' ? next(current) : next
    writeStorage(`draft:${id}`, value)
    return value
  })
  useEffect(() => {
    const el = composerRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 140)}px`
  }, [draft])
  useEffect(() => { if (tail) bottom.current?.scrollIntoView({ block: 'end' }) }, [session?.page, tail])
  useEffect(() => { setOlder([]); setBefore(null) }, [session?.controls.generation])
  useEffect(() => {
    try { const saved = sessionStorage.getItem(`command:${id}`); if (saved) setUncertain(JSON.parse(saved)) } catch { /* No persisted request. */ }
  }, [id])
  async function dispatch(mutation: Mutation): Promise<boolean> {
    setSending(true); setError('')
    try {
      sessionStorage.setItem(`command:${id}`, JSON.stringify(mutation))
      const result = await api<Operation>('/commands', mutation)
      sessionStorage.removeItem(`command:${id}`); setUncertain(null)
      setOperationId(result.id); query.setQueryData(['operation', result.id], result)
      await query.invalidateQueries({ queryKey: ['session', id] })
      if (result.state === 'failed') { setError(result.message || 'Action failed.'); return false }
      return true
    } catch (e) {
      setError((e as Error).message)
      if (e instanceof ApiError && e.status >= 400 && e.status < 500) { sessionStorage.removeItem(`command:${id}`); setUncertain(null) }
      else setUncertain(mutation)
      return false
    } finally { setSending(false) }
  }
  const act: Act = async (command: Command) => {
    if (!session || !connected) return false
    if (uncertain) { setError('Resolve the previous request before sending another action.'); return false }
    return dispatch({ id: crypto.randomUUID(), epoch: session.epoch, session_id: id, generation: session.controls.generation, command })
  }
  async function loadOlder(target?: number) {
    if (!session) return
    const at = target === undefined ? before ?? session.page.before : target + 40
    const value = await api<Session>(`/sessions/${id}?before=${at}`)
    if (value.controls.generation !== session.controls.generation) { await query.invalidateQueries({ queryKey: ['session', id] }); return }
    const node = scroll.current; const previousHeight = node?.scrollHeight || 0; const previousTop = node?.scrollTop || 0
    setTail(false); setBefore(value.page.before)
    setOlder(old => [...new Map([...old, ...value.page.entries].map(e => [e.index, e])).values()])
    requestAnimationFrame(() => { if (target !== undefined) document.getElementById(`entry-${target}`)?.scrollIntoView({ block: 'start' }); else if (node) node.scrollTop = previousTop + node.scrollHeight - previousHeight })
  }
  const entries = session ? [...new Map([...older, ...session.page.entries].map(e => [e.index, e])).values()].sort((a, b) => a.index - b.index) : []
  const c = session?.controls
  const model = c?.models.find(m => m.id === c.model)
  const effort = c?.efforts.find(([value]) => value === c.effort)?.[1]
  const groups = group(entries)
  const doneSteps = c?.plan.filter(p => p.status === 'completed').length || 0
  const current = c?.plan.find(p => p.status !== 'completed')
  const jump = (row: number) => { setControls(false); if (document.getElementById(`entry-${row}`)) { setTail(false); requestAnimationFrame(() => document.getElementById(`entry-${row}`)?.scrollIntoView({ block: 'start' })) } else void loadOlder(row).catch(e => setError(e.message)) }
  if (live.offline) return <Offline retry={() => { live.retry(); void sessionQuery.refetch() }} />
  return <div class="shell chat"
    onTouchStart={e => { if (e.touches.length === 1 && e.touches[0].clientX < 28) edgeSwipe.current = { x: e.touches[0].clientX, y: e.touches[0].clientY, t: Date.now() } }}
    onTouchEnd={e => {
      const s = edgeSwipe.current; edgeSwipe.current = null
      if (!s || !e.changedTouches.length) return
      const dx = e.changedTouches[0].clientX - s.x
      const dy = Math.abs(e.changedTouches[0].clientY - s.y)
      if (dx > 72 && dx > dy * 1.6 && Date.now() - s.t < 500) location.hash = '#/'
    }}
    onTouchCancel={() => { edgeSwipe.current = null }}>
    <header class="titlebar"><Link href="/" class="icon-button" aria-label="Back to sessions"><ChevronLeft size={18} /></Link><div class="chat-heading" onClick={() => scroll.current?.scrollTo({ top: 0, behavior: 'smooth' })}><h1 class="ellipsis">{session?.title || 'Session'}</h1>{session?.branch && <span class="faint ellipsis">{session.branch}</span>}</div><button class="icon-button" aria-label="Session controls" onClick={() => setControls(true)}><PanelRight size={16} /></button></header>
    <main class="panel thread">
      {!connected && <Connection />}{sessionQuery.error && <div class="notice-box error" role="alert">{sessionQuery.error.message}</div>}
      <div class="conversation" ref={scroll}
        onScroll={e => { const el = e.currentTarget; setTail(el.scrollHeight - el.scrollTop - el.clientHeight < 100) }}
        onTouchStart={e => { dragStartY.current = e.touches.length === 1 ? e.touches[0].clientY : null }}
        onTouchMove={e => {
          if (dragStartY.current === null || !e.touches.length) return
          if (Math.abs(e.touches[0].clientY - dragStartY.current) > 28 && document.activeElement === composerRef.current) {
            composerRef.current?.blur()
            dragStartY.current = null
          }
        }}>
        {!!session && (before ?? session.page.before) > 0 && <button class="ghost load-older" onClick={() => void loadOlder().catch(e => setError(e.message))}>Load earlier messages</button>}
        {session && groups.map((g, n) => Array.isArray(g)
          ? <Run key={`${session.controls.generation}:run:${g[0].index}`} entries={g} session={session} live={n === groups.length - 1 && session.controls.working} />
          : <Message key={`${session.controls.generation}:${g.index}`} entry={g} session={session}
            send={text => act({ kind: 'send', text, follow_up: steer ? 'steer' : 'queue' })}
            disabled={!connected || busy || !!uncertain || !!c?.loading || !!c?.permission_pending || !!c?.error} />)}
        {c?.working && <p class="working">Working…</p>}
        {c?.error && <div class="notice-box error">{c.error}</div>}
        {c?.question && <QuestionCard key={c.question.id} question={c.question} act={act} disabled={!connected || busy || !!uncertain} />}
        <div ref={bottom} />
        {!tail && <button class="jump" onClick={() => { setTail(true); bottom.current?.scrollIntoView({ block: 'end' }) }}><ChevronDown size={14} />Latest</button>}
      </div>
      <div class="composer-area">
        {error && <div class="notice-box error" role="alert">{error}</div>}
        {uncertain && <div class="notice-box warning"><span>{session && uncertain.epoch !== session.epoch ? 'The host restarted. Check the conversation and current settings before taking another action.' : 'The previous request has an uncertain result. Checking it reuses its request ID to avoid running it twice.'}</span><div class="button-row"><button disabled={!connected || sending || uncertain.epoch !== session?.epoch} onClick={() => void dispatch(uncertain)}>Check previous request</button><button class="ghost" onClick={() => { sessionStorage.removeItem(`command:${id}`); setUncertain(null); setError('') }}>I checked the session</button></div></div>}
        {(operation.error || (op && op.state !== 'completed')) && <div class={`notice-box ${op?.state === 'failed' || operation.error ? 'error' : ''}`} role="status"><span>{operation.error?.message || op?.message || (op?.state === 'running' ? 'Applying action…' : op?.state === 'failed' ? 'Action failed.' : 'Action needs your confirmation')}</span>{op?.state === 'needs_confirmation' && <div class="button-row"><button disabled={!connected || sending} onClick={() => void act({ kind: 'confirm', operation: op.id, accept: true })}>Continue</button><button class="ghost" disabled={!connected || sending} onClick={() => void act({ kind: 'confirm', operation: op.id, accept: false })}>Cancel</button></div>}{op?.state === 'failed' && <button class="icon-button small-icon" aria-label="Dismiss action status" onClick={() => setOperationId('')}><X size={12} /></button>}</div>}
        {(current || c?.background_work || !!c?.queued.length || c?.working) && <div class="pills">
          {c?.working && <button type="button" class={`pill ${steer ? 'on' : ''}`} onClick={() => setSteer(!steer)} aria-label="Follow-up mode">{steer ? 'Steer follow-ups' : 'Queue follow-ups'}</button>}
          {!!c?.queued.length && <button type="button" class={`pill ${showQueue ? 'on' : ''}`} aria-expanded={showQueue} onClick={() => setShowQueue(!showQueue)}>{c.queued.length} queued</button>}
          {c?.background_work && <span class="pill"><LoaderSmall />In background</span>}
          {current && <span class="pill"><LoaderSmall /><span class="ellipsis">{current.text}</span><span class="faint">{doneSteps + 1}/{c!.plan.length}</span></span>}
        </div>}
        {showQueue && !!c?.queued.length && <div class="queue-list">{c.queued.map((text, i) => <p key={i}>{text}</p>)}{c.queue_held && <button disabled={!connected || busy} onClick={() => void act({ kind: 'resume_queue' })}>Resume queue</button>}</div>}
        <div class="composer">
          <form onSubmit={async e => { e.preventDefault(); const text = draft; if (await act({ kind: 'send', text, follow_up: steer ? 'steer' : 'queue' })) { setAndSaveDraft(current => current === text ? '' : current); setTail(true) } }}>
            <textarea ref={composerRef} value={draft} onInput={e => setAndSaveDraft(e.currentTarget.value)} onFocus={() => { if (tail) setTimeout(() => bottom.current?.scrollIntoView({ block: 'end' }), 250) }} rows={1} maxLength={65536} enterkeyhint="enter" autoCorrect="on" autoCapitalize="sentences" aria-label="Message" placeholder="Ask anything…" />
            <div class="composer-bar">
              <button type="button" class="chip" onClick={() => setControls(true)} aria-label="Model and effort"><Logo harness={c?.model?.split(':')[0]} /><span class="chip-text">{model?.name || 'Agent default'}</span>{effort && <span class="badge roomy-only">{effort}</span>}<ChevronDown size={11} class="wide-only" /></button>
              <button type="button" class="chip fixed" onClick={() => setControls(true)} aria-label="Permissions"><Lock size={11} /><span class="chip-text">{permissions[c?.permission || ''] || 'Default'}</span><ChevronDown size={11} class="wide-only" /></button>
              <span class="spacer" />
              {c?.working
                ? <button type="button" class="interrupt" aria-label="Stop agent" disabled={!connected || sending} onClick={() => void act({ kind: 'interrupt' })}><Square size={11} /><span class="roomy-only">Interrupt</span></button>
                : null}
              <button class="primary send" aria-label="Send message" disabled={!connected || busy || !!uncertain || !draft.trim() || c?.loading || c?.permission_pending}><ArrowUp size={15} /></button>
            </div>
          </form>
        </div>
      </div>
    </main>
    <Dialog.Root open={controls} onOpenChange={setControls}><Dialog.Portal><Dialog.Overlay className="overlay" /><Dialog.Content className="sheet" {...controlsSwipe}><div class="sheet-heading"><Dialog.Title>Session controls</Dialog.Title><Dialog.Close className="icon-button" aria-label="Close session controls"><X size={16} /></Dialog.Close></div><Dialog.Description className="sr-only">Manage this session's model, permissions, worktree, actions, and status.</Dialog.Description>{session && <Controls session={session} act={act} disabled={!connected || busy || !!uncertain} jump={jump} />}</Dialog.Content></Dialog.Portal></Dialog.Root>
  </div>
}
function LoaderSmall() { return <span class="mini-spinner" aria-hidden="true" /> }

function DeviceMenu({ info, refresh }: { info: Info; refresh: () => void }) {
  const [open, setOpen] = useState(false)
  const [message, setMessage] = useState('')
  const [enabled, setEnabled] = useState(false)
  const deviceSwipe = useSwipeClose(() => setOpen(false))
  useEffect(() => { void navigator.serviceWorker?.getRegistration().then(async r => { const sub = await r?.pushManager.getSubscription(); setEnabled(!!sub); if (sub) await api('/push', { subscription: sub.toJSON() }) }).catch(() => {}) }, [])
  async function notifications() {
    try {
      if (!('Notification' in window) || !('PushManager' in window)) throw new Error('Install this app on your Home Screen, then enable notifications here.')
      const registration = await navigator.serviceWorker.getRegistration()
      if (!registration || !info.push_key) throw new Error('Finish installing the app and reopen it before enabling notifications.')
      if (enabled) { const sub = await registration.pushManager.getSubscription(); await api('/push', { subscription: null }); await sub?.unsubscribe(); setEnabled(false); return }
      if (await Notification.requestPermission() !== 'granted') throw new Error('Notifications are blocked. You can change this in your phone settings.')
      const key = Uint8Array.from(atob(info.push_key.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0))
      const subscription = await registration.pushManager.getSubscription() || await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key })
      await api('/push', { subscription: subscription.toJSON() }); setEnabled(true); setMessage('Notifications enabled. Your computer must remain awake.')
    } catch (e) { setMessage((e as Error).message) }
  }
  return <><button class="device-button icon-button" aria-label="Device settings" onClick={() => setOpen(true)}><Bell size={15} /></button><Dialog.Root open={open} onOpenChange={setOpen}><Dialog.Portal><Dialog.Overlay className="overlay" /><Dialog.Content className="sheet device-sheet" {...deviceSwipe}><div class="sheet-heading"><Dialog.Title>This device</Dialog.Title><Dialog.Close className="icon-button" aria-label="Close device settings"><X size={16} /></Dialog.Close></div><Dialog.Description className="muted">Private access to your computer through Tailscale.</Dialog.Description><div class="section-label">Notifications</div>{isIos() && !isStandalone() && <p class="install-hint">Install to your Home Screen (Share → Add to Home Screen) to receive push alerts on iPhone.</p>}<button class="action-row" onClick={() => void notifications()}>{enabled ? <Check size={14} /> : <Bell size={14} />}{enabled ? 'Disable notifications' : 'Enable notifications'}</button>{message && <p class="muted" role="status">{message}</p>}<p class="hint">Alerts can arrive without Tailscale. Opening sessions and taking actions needs a connection.</p><div class="section-label">This device</div><button class="action-row" onClick={() => { for (const key of Object.keys(localStorage)) if (key.startsWith('draft:')) localStorage.removeItem(key); sessionStorage.clear(); location.reload() }}>Clear local drafts</button><button class="action-row danger" onClick={async () => { try { await api('/logout', {}); client.clear(); refresh() } catch (e) { setMessage((e as Error).message) } }}>Unpair this device</button></Dialog.Content></Dialog.Portal></Dialog.Root></>
}
function App() {
  useNativeEnvironment()
  const info = useQuery({ queryKey: ['info'], queryFn: () => api<Info>('/info'), refetchInterval: 30000 })
  const [update, setUpdate] = useState<ServiceWorkerRegistration | null>(null)
  useEffect(() => {
    if (!import.meta.env.PROD || !('serviceWorker' in navigator)) return
    void navigator.serviceWorker.register('/sw.js').then(registration => {
      if (registration.waiting) setUpdate(registration)
      registration.addEventListener('updatefound', () => registration.installing?.addEventListener('statechange', () => { if (registration.waiting && navigator.serviceWorker.controller) setUpdate(registration) }))
    }).catch(() => {})
    const changed = () => location.reload()
    navigator.serviceWorker.addEventListener('controllerchange', changed)
    return () => navigator.serviceWorker.removeEventListener('controllerchange', changed)
  }, [])
  useEffect(() => {
    if (info.data?.paired) takeHashPairToken()
  }, [info.data?.paired])
  if (!info.data && info.error) return <Offline retry={() => void info.refetch()} />
  if (!info.data) return <main class="welcome"><div class="welcome-card"><span class="logo logo-m4code brand-mark" aria-hidden="true" /><h1>m4code</h1><p class="muted">Connecting to your computer…</p></div></main>
  if (info.data.version !== 1) return <main class="welcome"><div class="welcome-card"><h1>App update needed</h1><p class="muted">Reload to match your desktop version. Your drafts are saved.</p><button class="primary" onClick={() => location.reload()}>Reload</button></div></main>
  if (!info.data.paired) return <Pair refresh={() => void info.refetch()} />
  return <><Router hook={useHashLocation}><Switch><Route path="/session/:id">{params => <Chat key={params.id} id={params.id} />}</Route><Route><Sessions /></Route></Switch></Router><DeviceMenu info={info.data} refresh={() => void info.refetch()} />{update && <button class="update" onClick={() => update.waiting?.postMessage('SKIP_WAITING')}>Update available · Reload</button>}</>
}
render(<QueryClientProvider client={client}><App /></QueryClientProvider>, document.getElementById('app')!)
