/**
 * Binance request signing (HMAC-SHA256 and Ed25519).
 *
 * Both schemes sign the same payload: all request parameters except
 * `signature`, sorted alphabetically by name, joined as `k=v` with `&`, with
 * NO percent-encoding. HMAC output is hex; Ed25519 output is base64.
 * The HMAC test vectors in `tests/signing.test.ts` come from the official
 * WebSocket API documentation.
 */
import type { Credentials } from '../../core/types';

export type ParamValue = string | number | boolean | undefined;

/** Build the canonical signature payload. */
export function signaturePayload(params: Record<string, ParamValue>): string {
  return Object.keys(params)
    .filter((k) => k !== 'signature' && params[k] !== undefined)
    .sort()
    .map((k) => `${k}=${String(params[k])}`)
    .join('&');
}

export function bytesToHex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function bytesToBase64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(s);
}

export function base64ToBytes(b64: string): Uint8Array {
  const s = atob(b64.trim());
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

const enc = new TextEncoder();

export async function hmacSha256Hex(secret: string, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(payload));
  return bytesToHex(new Uint8Array(sig));
}

/** Ed25519 private key seed (base64, 32 bytes) → WebCrypto CryptoKey. */
async function importEd25519(seedB64: string): Promise<CryptoKey> {
  const seed = base64ToBytes(seedB64);
  if (seed.length !== 32) throw new Error('Ed25519 private key must be a 32-byte seed (base64)');
  // PKCS#8 DER wrapper for Ed25519: 302e020100300506032b657004220420 || seed
  const der = new Uint8Array(48);
  der.set([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20]);
  der.set(seed, 16);
  return crypto.subtle.importKey('pkcs8', der, { name: 'Ed25519' }, false, ['sign']);
}

export async function ed25519SignBase64(seedB64: string, payload: string): Promise<string> {
  const key = await importEd25519(seedB64);
  const sig = await crypto.subtle.sign('Ed25519', key, enc.encode(payload));
  return bytesToBase64(new Uint8Array(sig));
}

export async function ed25519Supported(): Promise<boolean> {
  try {
    await ed25519SignBase64('AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=', 'ping');
    return true;
  } catch {
    return false;
  }
}

/**
 * Sign a parameter set. Adds `apiKey`, `timestamp` (server-corrected) and
 * `signature`. Returns a fresh object with string values only.
 */
export async function signParams(
  params: Record<string, ParamValue>,
  creds: Pick<Credentials, 'apiKey' | 'secret' | 'keyType'>,
  clockOffsetMs: number,
): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined) out[k] = String(v);
  }
  out['apiKey'] = creds.apiKey;
  if (out['timestamp'] === undefined) out['timestamp'] = String(Date.now() + clockOffsetMs);
  const payload = signaturePayload(out);
  out['signature'] = creds.keyType === 'ed25519' ? await ed25519SignBase64(creds.secret, payload) : await hmacSha256Hex(creds.secret, payload);
  return out;
}
