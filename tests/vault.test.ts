import { describe, it, expect } from 'vitest';
import { Vault, WrongPassphraseError, DEFAULT_ITERATIONS } from '../src/crypto/vault';

describe('Vault', () => {
  it('round-trips JSON and uses a unique IV per encryption', async () => {
    const v = await Vault.create('correct horse battery staple', 1000);
    const a = await v.encryptJson({ apiKey: 'k', secret: 's' });
    const b = await v.encryptJson({ apiKey: 'k', secret: 's' });
    expect(a).not.toEqual(b);
    expect(a.iv).not.toBe(b.iv);
    expect(await v.decryptJson(a)).toEqual({ apiKey: 'k', secret: 's' });
    expect(a.iterations).toBe(1000);
    expect(DEFAULT_ITERATIONS).toBe(310_000);
  });

  it('rejects a wrong passphrase via the check value', async () => {
    const v = await Vault.create('correct horse battery staple', 1000);
    const check = await v.makeCheck();
    await expect(Vault.open('wrong passphrase', { ...check, check })).rejects.toBeInstanceOf(WrongPassphraseError);
    const again = await Vault.open('correct horse battery staple', { ...check, check });
    expect(await again.decryptString(check)).toBe('xecution-vault-check');
  });

  it('detects tampered ciphertext (AES-GCM authentication)', async () => {
    const v = await Vault.create('correct horse battery staple', 1000);
    const blob = await v.encryptString('hello');
    const raw = atob(blob.ct);
    const bytes = Uint8Array.from(raw, (c) => c.charCodeAt(0));
    bytes[0] = bytes[0]! ^ 0x01;
    blob.ct = btoa(String.fromCharCode(...bytes));
    await expect(v.decryptString(blob)).rejects.toThrow();
  });

  it('refuses short passphrases and closes irreversibly', async () => {
    await expect(Vault.create('short')).rejects.toThrow(/8 characters/);
    const v = await Vault.create('correct horse battery staple', 1000);
    v.close();
    await expect(v.encryptString('x')).rejects.toThrow(/closed/);
  });
});
