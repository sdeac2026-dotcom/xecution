/**
 * Passphrase vault for API credentials.
 *
 * Credentials are encrypted with AES-256-GCM under a key derived from the
 * user's passphrase via PBKDF2-SHA256 (310 000 iterations, OWASP 2023
 * guidance). Only the ciphertext is persisted; the passphrase and derived key
 * live in the Worker's memory for as long as the vault is open and are
 * dropped on lock. A wrong passphrase is detected via an authenticated
 * `check` value rather than by garbled plaintext.
 *
 * Threat model: protects credentials at rest (browser profile, synced
 * storage, backups) and keeps plaintext out of the UI thread. It cannot
 * protect against malware running in the origin or a compromised browser.
 */
export interface EncryptedBlob {
  v: 1;
  kdf: 'PBKDF2-SHA256';
  iterations: number;
  salt: string; // base64
  iv: string; // base64
  ct: string; // base64 (includes GCM tag)
}

export const DEFAULT_ITERATIONS = 310_000;
const CHECK_PLAINTEXT = 'xecution-vault-check';

const enc = new TextEncoder();
const dec = new TextDecoder();

function b64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

function unb64(s: string): Uint8Array<ArrayBuffer> {
  const raw = atob(s);
  const out = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

function randomBytes(n: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(n));
  crypto.getRandomValues(out);
  return out;
}

async function deriveKey(passphrase: string, salt: Uint8Array<ArrayBuffer>, iterations: number): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey('raw', enc.encode(passphrase), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations, hash: 'SHA-256' }, material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

export class Vault {
  private key: CryptoKey | undefined;
  readonly iterations: number;
  readonly salt: Uint8Array<ArrayBuffer>;
  private open = true;

  private constructor(key: CryptoKey, salt: Uint8Array<ArrayBuffer>, iterations: number) {
    this.key = key;
    this.salt = salt;
    this.iterations = iterations;
  }

  /** Create a vault with a fresh salt. */
  static async create(passphrase: string, iterations = DEFAULT_ITERATIONS): Promise<Vault> {
    if (passphrase.length < 8) throw new Error('Passphrase must be at least 8 characters');
    const salt = randomBytes(16);
    return new Vault(await deriveKey(passphrase, salt, iterations), salt, iterations);
  }

  /** Re-open a vault from a stored blob (which doubles as the password check). */
  static async open(passphrase: string, check: EncryptedBlob & { check: EncryptedBlob }): Promise<Vault> {
    const salt = unb64(check.salt);
    const key = await deriveKey(passphrase, salt, check.iterations);
    const v = new Vault(key, salt, check.iterations);
    const ok = await v.decryptString(check.check).then((s) => s === CHECK_PLAINTEXT).catch(() => false);
    if (!ok) {
      v.close();
      throw new WrongPassphraseError();
    }
    return v;
  }

  /** A blob that can be stored and later used to verify the passphrase. */
  async makeCheck(): Promise<EncryptedBlob> {
    return this.encryptString(CHECK_PLAINTEXT);
  }

  async encryptString(plaintext: string): Promise<EncryptedBlob> {
    this.assertOpen();
    const iv = randomBytes(12);
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, this.keyForUse(), enc.encode(plaintext));
    return { v: 1, kdf: 'PBKDF2-SHA256', iterations: this.iterations, salt: b64(this.salt), iv: b64(iv), ct: b64(new Uint8Array(ct)) };
  }

  async decryptString(blob: EncryptedBlob): Promise<string> {
    this.assertOpen();
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(blob.iv) }, this.keyForUse(), unb64(blob.ct));
    return dec.decode(pt);
  }

  async encryptJson<T>(value: T): Promise<EncryptedBlob> {
    return this.encryptString(JSON.stringify(value));
  }

  async decryptJson<T>(blob: EncryptedBlob): Promise<T> {
    return JSON.parse(await this.decryptString(blob)) as T;
  }

  /** Drop the key. The vault cannot be used afterwards. */
  close(): void {
    this.open = false;
    // CryptoKey objects are not zeroable; dropping the reference is the best available.
    this.key = undefined;
  }

  private keyForUse(): CryptoKey {
    this.assertOpen();
    if (!this.key) throw new Error('Vault is closed');
    return this.key;
  }

  private assertOpen(): void {
    if (!this.open) throw new Error('Vault is closed');
  }
}

export class WrongPassphraseError extends Error {
  constructor() {
    super('Wrong passphrase');
    this.name = 'WrongPassphraseError';
  }
}

/** Serialisable bundle persisted in the vault store. */
export interface VaultRecord {
  createdAt: number;
  check: EncryptedBlob;
  /** venue → encrypted credentials */
  credentials: Record<string, EncryptedBlob>;
}
