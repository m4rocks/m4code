import { describe, expect, it } from 'vitest'
import { defaultDeviceName, extractPairToken } from './pair'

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

  it('picks a clean default device name from the browser environment', () => {
    expect(defaultDeviceName('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)', 'iPhone', 5)).toBe('iPhone')
    expect(defaultDeviceName('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 'MacIntel', 5)).toBe('iPad')
    expect(defaultDeviceName('Mozilla/5.0 (Linux; Android 15; Pixel 9)', 'Linux armv8l', 5)).toBe('Android phone')
    expect(defaultDeviceName('Unknown', '', 0)).toBe('Phone')
  })
})
