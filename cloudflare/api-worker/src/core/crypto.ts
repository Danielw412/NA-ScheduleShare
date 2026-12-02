import { createHash, createHmac, timingSafeEqual } from 'node:crypto'

/**
 * Synchronous hashing for code that runs inside a database transaction
 * (WebCrypto's digest is asynchronous). `node:crypto` is available in Workers
 * through `nodejs_compat`.
 */

/** `encode(digest(value, 'sha256'), 'hex')`. */
export function sha256Hex(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex')
}

export function hmacSha256Hex(key: string | Uint8Array, value: string): string {
  return createHmac('sha256', key).update(value).digest('hex')
}

export function toHex(bytes: Uint8Array): string {
  let hex = ''
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0')
  return hex
}

/** URL-safe base64 without padding. */
export function toBase64Url(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** Compares two secrets without leaking where they differ. */
export function constantTimeEqual(left: string, right: string): boolean {
  const a = createHash('sha256').update(left).digest()
  const b = createHash('sha256').update(right).digest()
  return timingSafeEqual(a, b) && left.length === right.length
}
