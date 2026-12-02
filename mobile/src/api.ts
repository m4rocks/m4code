import { useEffect, useState } from 'preact/hooks'
import { useQueryClient } from '@tanstack/preact-query'

export class ApiError extends Error { constructor(public status: number, message: string) { super(message) } }
export async function api<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(`/api/v1${path}`, {
    method: body === undefined ? 'GET' : 'POST', credentials: 'same-origin', cache: 'no-store',
    headers: body === undefined ? {} : { 'Content-Type': 'application/json', 'X-M4code-Request': '1' },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(15000),
  })
  const value = await response.json()
  if (!response.ok) throw new ApiError(response.status, value.error || 'The host could not complete this request.')
  return value as T
}

/** Live state of the computer, kept current for as long as the screen is open.
 *
 * Reads the server's event stream with `fetch`, which carries the device cookie exactly like the API calls, rather than
 * `EventSource`, whose cookie and buffering behaviour differ between browsers. When no event arrives for a few seconds
 * (a stalled stream, a buffering proxy, a phone waking up), it asks for a snapshot directly. `connected` means the
 * computer answered recently; `offline` means it has not for long enough to show the offline screen. */
export function useLive(sessionId?: string) {
  const query = useQueryClient()
  const key = sessionId ? ['session', sessionId] : ['sessions']
  const path = sessionId ? `/sessions/${encodeURIComponent(sessionId)}` : '/sessions'
  const [last, setLast] = useState(() => Date.now())
  const [now, setNow] = useState(() => Date.now())
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let stopped = false
    let stream: AbortController | undefined
    let heard = Date.now()
    const alive = (value?: unknown) => {
      heard = Date.now(); setLast(heard)
      if (value && typeof value === 'object' && !('error' in value)) query.setQueryData(key, value)
    }
    async function listen() {
      let delay = 500
      while (!stopped) {
        if (document.visibilityState !== 'hidden') {
          stream = new AbortController()
          try {
            const response = await fetch(`/api/v1/events${sessionId ? `?session_id=${encodeURIComponent(sessionId)}` : ''}`, { credentials: 'same-origin', cache: 'no-store', signal: stream.signal, headers: { Accept: 'text/event-stream' } })
            if (response.status === 401) void query.invalidateQueries({ queryKey: ['info'] })
            if (response.ok && response.body) {
              const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
              let buffer = ''
              for (;;) {
                const { value, done } = await reader.read()
                if (done) break
                buffer = (buffer + value).replace(/\r\n/g, '\n')
                for (let end = buffer.indexOf('\n\n'); end >= 0; end = buffer.indexOf('\n\n')) {
                  const block = buffer.slice(0, end); buffer = buffer.slice(end + 2)
                  const lines = block.split('\n')
                  const event = lines.find(line => line.startsWith('event:'))?.slice(6).trim()
                  if (event === 'heartbeat') { alive(); continue }
                  if (event !== 'snapshot') continue
                  const data = lines.filter(l => l.startsWith('data:')).map(l => l.slice(5).trimStart()).join('\n')
                  if (!data) continue
                  delay = 500
                  try { alive(JSON.parse(data)) } catch { /* Wait for the next snapshot. */ }
                }
              }
            }
          } catch { /* Reconnect below. */ }
        }
        if (stopped) return
        await new Promise(r => setTimeout(r, delay)); delay = Math.min(delay * 2, 8000)
      }
    }
    // When the stream has gone quiet, ask directly; this also keeps data current if streaming never works on a network.
    const watchdog = window.setInterval(async () => {
      setNow(Date.now())
      if (document.visibilityState === 'hidden' || Date.now() - heard < 3000) return
      try { alive(await api(path)) } catch { /* Still unreachable. */ }
    }, 1500)
    const wake = () => { if (document.visibilityState === 'visible') { heard = 0; stream?.abort() } }
    document.addEventListener('visibilitychange', wake)
    window.addEventListener('online', wake)
    void listen()
    return () => { stopped = true; stream?.abort(); clearInterval(watchdog); document.removeEventListener('visibilitychange', wake); window.removeEventListener('online', wake) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, attempt, query])
  const quiet = now - last
  return {
    connected: quiet < 5000,
    offline: quiet > 15000,
    retry: () => { setLast(Date.now()); setNow(Date.now()); setAttempt(a => a + 1) },
  }
}

export function readStorage(key: string) { try { return localStorage.getItem(key) || '' } catch { return '' } }
export function writeStorage(key: string, value: string) { try { if (value) localStorage.setItem(key, value); else localStorage.removeItem(key) } catch { /* Private browsing/storage pressure must not prevent chat. */ } }
