import { afterEach, expect, test, vi } from 'vitest'
import { api, ApiError } from './api'
afterEach(() => vi.unstubAllGlobals())
test('mutations carry same-origin credentials and CSRF headers without retries', async () => {
  const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: 'Device revoked' }), { status: 401 }))
  vi.stubGlobal('fetch', fetcher)
  await expect(api('/commands', { id: 'one' })).rejects.toBeInstanceOf(ApiError)
  expect(fetcher).toHaveBeenCalledTimes(1)
  expect(fetcher.mock.calls[0][1]).toMatchObject({ method: 'POST', credentials: 'same-origin', cache: 'no-store', headers: { 'X-M4code-Request': '1', 'Content-Type': 'application/json' } })
})
