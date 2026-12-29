import { describe, it, expect } from 'vitest';
import { hmacSha256Hex, signaturePayload, signParams, ed25519SignBase64, ed25519Supported, bytesToBase64, base64ToBytes } from '../src/exchanges/binance/sign';
import { okxSign, okxWsLoginSign, isoTimestamp } from '../src/exchanges/okx/adapter';

// Vectors copied from Binance's official WebSocket API documentation.
const SECRET = 'NhqPtmdSJYdKjVHjA7PZj4Mge3R5YNiP1e3UZjInClVN65XAbvqqM6A7H5fATj0j';
const KEY = 'vmPUZE6mv9SD5VNHk4HlWFsOr6aKE2zvsw0MuIgwCIPy6utIco14y7Ju91duEh8A';

describe('binance HMAC signing (official vectors)', () => {
  it('produces the documented signature for an ASCII payload', async () => {
    const payload =
      'apiKey=vmPUZE6mv9SD5VNHk4HlWFsOr6aKE2zvsw0MuIgwCIPy6utIco14y7Ju91duEh8A&price=52000.00&quantity=0.01000000&recvWindow=100&side=SELL&symbol=BTCUSDT&timeInForce=GTC&timestamp=1645423376532&type=LIMIT';
    const sig = await hmacSha256Hex(SECRET, payload);
    expect(sig.toLowerCase()).toBe('aa1b5712c094bc4e57c05a1a5c1fd8d88dcd628338ea863fec7b88e59fe2db24');
  });

  it('produces the documented signature for a non-ASCII symbol (full-width digits)', async () => {
    const payload =
      'apiKey=vmPUZE6mv9SD5VNHk4HlWFsOr6aKE2zvsw0MuIgwCIPy6utIco14y7Ju91duEh8A&price=0.10000000&quantity=1.00000000&recvWindow=5000&side=BUY&symbol=１２３４５６&timeInForce=GTC&timestamp=1645423376532&type=LIMIT';
    const sig = await hmacSha256Hex(SECRET, payload);
    expect(sig.toLowerCase()).toBe('b33892ae8e687c939f4468c6268ddd4c40ac1af18ad19a064864c47bae0752cd');
  });

  it('builds the payload alphabetically, raw (no percent-encoding), without `signature`', () => {
    const p = signaturePayload({
      symbol: 'BTCUSDT',
      side: 'BUY',
      type: 'LIMIT',
      timeInForce: 'GTC',
      quantity: '0.01000000',
      price: '52000.00',
      timestamp: 1645423376532,
      apiKey: KEY,
      recvWindow: 100,
      signature: 'ignored',
    });
    expect(p).toBe(
      'apiKey=vmPUZE6mv9SD5VNHk4HlWFsOr6aKE2zvsw0MuIgwCIPy6utIco14y7Ju91duEh8A&price=52000.00&quantity=0.01000000&recvWindow=100&side=BUY&symbol=BTCUSDT&timeInForce=GTC&timestamp=1645423376532&type=LIMIT',
    );
  });

  it('signParams adds apiKey/timestamp/signature and uses the clock offset', async () => {
    const before = Date.now();
    const out = await signParams({ symbol: 'BTCUSDT', side: 'BUY' }, { apiKey: KEY, secret: SECRET, keyType: 'hmac' }, 5000);
    const ts = Number(out['timestamp']);
    expect(ts).toBeGreaterThanOrEqual(before + 5000);
    expect(out['apiKey']).toBe(KEY);
    expect(out['signature']).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('binance Ed25519 signing', () => {
  it('cross-checks WebCrypto against node:crypto for the same seed', async () => {
    const nodeCrypto = await import('node:crypto');
    const seed = nodeCrypto.randomBytes(32);
    const seedB64 = bytesToBase64(seed);
    expect(Buffer.from(base64ToBytes(seedB64))).toEqual(seed);
    const { privateKey } = nodeCrypto.generateKeyPairSync('ed25519');
    // Build a PKCS#8 key from the seed the same way node would.
    const der = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]);
    const pk = nodeCrypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
    const payload = `apiKey=${KEY}&timestamp=1700000000000`;
    const expected = nodeCrypto.sign(null, Buffer.from(payload), pk);
    const got = await ed25519SignBase64(seedB64, payload);
    expect(Buffer.from(base64ToBytes(got))).toEqual(expected);
    void privateKey;
  });

  it('reports support consistently', async () => {
    expect(typeof (await ed25519Supported())).toBe('boolean');
  });
});

describe('okx signing', () => {
  it('computes the documented login signature shape (HMAC-SHA256 + base64)', async () => {
    const ts = '2020-12-08T09:08:57.715Z';
    const sign = await okxWsLoginSign('secret', ts);
    // Recompute independently with node:crypto.
    const nodeCrypto = await import('node:crypto');
    const expected = nodeCrypto.createHmac('sha256', 'secret').update(`${ts}GET/users/self/verify`).digest('base64');
    expect(sign).toBe(expected);
  });

  it('includes method, path (with query) and body in the pre-hash', async () => {
    const ts = '2020-12-08T09:08:57.715Z';
    const sign = await okxSign('secret', ts, 'GET', '/api/v5/account/balance?ccy=BTC');
    const nodeCrypto = await import('node:crypto');
    const expected = nodeCrypto.createHmac('sha256', 'secret').update(`${ts}GET/api/v5/account/balance?ccy=BTC`).digest('base64');
    expect(sign).toBe(expected);

    const post = await okxSign('secret', ts, 'POST', '/api/v5/trade/order', '{"instId":"BTC-USDT"}');
    const expectedPost = nodeCrypto.createHmac('sha256', 'secret').update(`${ts}POST/api/v5/trade/order{"instId":"BTC-USDT"}`).digest('base64');
    expect(post).toBe(expectedPost);
  });

  it('formats timestamps as ISO-8601 UTC with milliseconds', () => {
    expect(isoTimestamp(Date.UTC(2020, 11, 8, 9, 8, 57, 715))).toBe('2020-12-08T09:08:57.715Z');
  });
});
