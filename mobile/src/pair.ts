const TOKEN_PATTERN = /^[a-f0-9]{16,128}$/i

/** Pull a single-use pairing token out of a scanned QR payload or URL hash. */
export function extractPairToken(input: string, currentOrigin: string): { token: string } | { error: string } {
  const trimmed = input.trim()
  let fragment = ''
  if (/^https?:\/\//i.test(trimmed)) {
    let url: URL
    try { url = new URL(trimmed) } catch { return { error: 'That is not a valid m4code pairing QR code.' } }
    if (url.origin !== currentOrigin) return { error: 'This QR code is for a different computer.' }
    fragment = url.hash
  } else if (trimmed.startsWith('#') || trimmed.startsWith('pair=')) {
    fragment = trimmed
  } else {
    return { error: 'That is not a m4code pairing QR code.' }
  }
  const params = new URLSearchParams(fragment.replace(/^#\/?/, ''))
  const token = params.get('pair')?.trim() || ''
  if (!TOKEN_PATTERN.test(token)) return { error: 'That is not a m4code pairing QR code.' }
  return { token }
}

/** Read and immediately strip `#pair=<token>` from the current URL so it never stays in history. */
export function takeHashPairToken(): string | null {
  if (!location.hash.includes('pair=')) return null
  const result = extractPairToken(location.hash, location.origin)
  history.replaceState(null, '', `${location.pathname}${location.search}#/`)
  return 'token' in result ? result.token : null
}

/** Pick a sensible device label automatically so QR pairing needs no form. */
export function defaultDeviceName(
  ua = typeof navigator !== 'undefined' ? navigator.userAgent : '',
  platform = typeof navigator !== 'undefined' ? navigator.platform : '',
  touchPoints = typeof navigator !== 'undefined' ? navigator.maxTouchPoints : 0,
  standalone = typeof window !== 'undefined' && Boolean((navigator as Navigator & { standalone?: boolean }).standalone || window.matchMedia?.('(display-mode: standalone)').matches),
): string {
  if (/iPad/i.test(ua) || (platform === 'MacIntel' && touchPoints > 1)) return standalone ? 'iPad' : 'iPad (Safari)'
  if (/iPhone|iPod/i.test(ua)) return standalone ? 'iPhone' : 'iPhone (Safari)'
  if (/Android/i.test(ua)) return 'Android phone'
  if (/Mac/i.test(ua)) return 'Mac'
  return 'Phone'
}
