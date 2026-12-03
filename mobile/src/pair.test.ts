import { describe, expect, it } from 'vitest'
import { defaultDeviceName, extractPairToken, takeHashPairToken } from './pair'

const ORIGIN = 'https://workstation.tail.ts.net:8734'
const TOKEN = '0123456789abcdef0123456789abcdef'

describe('QR pairing helpers', () => {
  it('extracts a token from a matching pairing URL or hash fragment', () => {
    expect(extractPairToken(`${ORIGIN}/#pair=${TOKEN}`, ORIGIN)).toEqual({ token: TOKEN })
    expect(extractPairToken(`#pair=${TOKEN}`, ORIGIN)).toEqual({ token: TOKEN })
  })

  it('rejects QR codes for another computer or unrelated content', () => {
    expect(extractPairToken(`https://other.tail.ts.net:8734/#pair=${TOKEN}`, ORIGIN)).toEqual({
      error: 'This QR code is for a different computer.',
    })
    expect(extractPairToken('https://example.com', ORIGIN)).toEqual({
      error: 'This QR code is for a different computer.',
    })
    expect(extractPairToken('not-a-qr-link', ORIGIN)).toEqual({
      error: 'That is not a m4code pairing QR code.',
    })
    expect(extractPairToken(`${ORIGIN}/#pair=123456`, ORIGIN)).toEqual({
      error: 'That is not a m4code pairing QR code.',
    })
  })

  it('strips #pair from the URL for both valid and invalid tokens', () => {
    const replaced: string[] = []
    Object.defineProperty(globalThis, 'location', {
      configurable: true,
      value: { origin: ORIGIN, pathname: '/', search: '', hash: `#pair=${TOKEN}` },
    })
    Object.defineProperty(globalThis, 'history', {
      configurable: true,
      value: { replaceState: (_s: unknown, _t: string, url: string) => { replaced.push(url) } },
    })
    expect(takeHashPairToken()).toBe(TOKEN)
    expect(replaced).toEqual(['/#/'])

    Object.defineProperty(globalThis, 'location', {
      configurable: true,
      value: { origin: ORIGIN, pathname: '/', search: '', hash: '#pair=short' },
    })
    expect(takeHashPairToken()).toBeNull()
    expect(replaced).toEqual(['/#/', '/#/'])
  })

  it('picks a clean default device name from the browser environment', () => {
    expect(defaultDeviceName('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)', 'iPhone', 5, true)).toBe('iPhone')
    expect(defaultDeviceName('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)', 'iPhone', 5, false)).toBe('iPhone (Safari)')
    expect(defaultDeviceName('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 'MacIntel', 5, true)).toBe('iPad')
    expect(defaultDeviceName('Mozilla/5.0 (Linux; Android 15; Pixel 9)', 'Linux armv8l', 5, false)).toBe('Android phone')
    expect(defaultDeviceName('Unknown', '', 0, false)).toBe('Phone')
  })
})
