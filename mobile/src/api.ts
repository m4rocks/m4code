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

export function useLive(sessionId?: string) {
  const query = useQueryClient()
  const [connected, setConnected] = useState(false)
  useEffect(() => {
    let source: EventSource | undefined
    let last = Date.now()
    function start() {
      source?.close()
      setConnected(false)
      if (document.visibilityState === 'hidden') return
      source = new EventSource(`/api/v1/events${sessionId ? `?session_id=${encodeURIComponent(sessionId)}` : ''}`)
      source.addEventListener('snapshot', event => {
        const value = JSON.parse((event as MessageEvent).data)
        last = Date.now()
        if (value.error) { setConnected(false); void query.invalidateQueries({ queryKey: ['sessions'] }); return }
        setConnected(true)
        query.setQueryData(sessionId ? ['session', sessionId] : ['sessions'], value)
      })
      source.addEventListener('heartbeat', () => { last = Date.now(); setConnected(true) })
      source.onerror = () => { setConnected(false); void query.invalidateQueries({ queryKey: ['info'] }) }
      void query.invalidateQueries({ queryKey: ['info'] })
    }
    function changed() { start() }
    start()
    const timer = window.setInterval(() => { if (Date.now() - last > 45000 && document.visibilityState === 'visible') start() }, 10000)
    document.addEventListener('visibilitychange', changed)
    window.addEventListener('online', changed)
    window.addEventListener('offline', changed)
    return () => { source?.close(); clearInterval(timer); document.removeEventListener('visibilitychange', changed); window.removeEventListener('online', changed); window.removeEventListener('offline', changed) }
  }, [sessionId, query])
  return connected
}

export function readStorage(key: string) { try { return localStorage.getItem(key) || '' } catch { return '' } }
export function writeStorage(key: string, value: string) { try { if (value) localStorage.setItem(key, value); else localStorage.removeItem(key) } catch { /* Private browsing/storage pressure must not prevent chat. */ } }
