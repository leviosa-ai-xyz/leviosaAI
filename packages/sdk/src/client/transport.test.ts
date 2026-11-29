import { describe, expect, it } from 'vitest';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { LEVIOSA_API_URL, Leviosa } from './leviosa.js';
import { fromViemAccount } from './signer.js';
import { isLeviosaError, isUserRejection, LeviosaError } from './errors.js';
import { toTurn } from './turn.js';
import type { Proposal } from './types.js';

const account = privateKeyToAccount(generatePrivateKey());
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
const futureToken = () => `${btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).replace(/=+$/, '')}.sig`;

const proposal: Proposal = {
  id: 'p1',
  intent: { intent: 'transfer', asset: 'USDC', amount: '10', sourceChain: 'Base', targetChain: 'Base' },
  steps: [{ step: 1, chain: '8453', to: '0x1', calldata: '0x', value: '0', description: 'send' }],
  totalSteps: 1,
  estimatedGas: '0',
  createdAt: '2026-10-09T00:00:00Z',
};

type Handler = (body: any, headers: Record<string, string>) => Response | Promise<Response> | 'drop';

/** Routes by path; 'drop' simulates a connection that dies after the request left. */
function api(routes: Record<string, Handler>) {
  const calls: { url: string; path: string; body: any; headers: Record<string, string> }[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname.replace(/^\/api/, '');
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, path, body, headers });
    const h = routes[path];
    if (!h) return json({ error: `no route ${path}` }, 404);
    const out = await h(body, headers);
    if (out === 'drop') throw new TypeError('network connection lost');
    return out;
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const signedIn = () => {
  const token = futureToken();
  return {
    '/auth/nonce': () => json({ message: 'Sign in\nnonce: 1' }),
    '/auth/verify': () => json({ token }),
    '/supertx/quote': () => json({ success: true, quote: { payloadToSign: [{ hashToSign: '0x' + 'ab'.repeat(32) }] } }),
  } satisfies Record<string, Handler>;
};

describe('configuration', () => {
  it('defaults to the production API and appends /api itself', async () => {
    const { fetchImpl, calls } = api({ '/health': () => json({ status: 'ok' }) });
    const lv = new Leviosa({ fetch: fetchImpl });
    expect(lv.apiUrl).toBe(LEVIOSA_API_URL);
    expect(await lv.ping()).toBe(true);
    expect(calls[0]!.url).toBe('https://sdk-api.leviosaai.com/api/health');
  });

  it.each([
    [{ apiUrl: 'https://sdk-api.leviosaai.com/api' }, /origin only/],
    [{ apiUrl: 'sdk-api.leviosaai.com' }, /http\(s\) origin/],
    [{ apiKey: 'sk_live_abc' }, /secret key/],
    [{ apiKey: ' SK_live_abc' }, /secret key/],
    [{ apiKey: 'live_abc' }, /publishable key/],
  ])('rejects %o as a CONFIG error', (config, message) => {
    expect(() => new Leviosa(config)).toThrow(message);
    try {
      new Leviosa(config);
    } catch (e) {
      expect(isLeviosaError(e, 'CONFIG')).toBe(true);
    }
  });

  it('accepts a publishable key and sends it', async () => {
    const { fetchImpl, calls } = api({ '/health': () => json({}) });
    await new Leviosa({ fetch: fetchImpl, apiKey: 'pk_live_ABC123' }).ping();
    expect(calls[0]!.headers['X-Leviosa-Key']).toBe('pk_live_ABC123');
  });
});

describe('timeouts, retries and server errors', () => {
  it('times a hung request out as REQUEST_TIMEOUT', async () => {
    const fetchImpl = ((_url: string, init?: RequestInit) =>
      new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))))) as typeof fetch;
    const lv = new Leviosa({ fetch: fetchImpl, timeoutMs: 30, retries: 0, signer: fromViemAccount(account) });
    await expect(lv.balances(account.address)).rejects.toSatisfy((e) => isLeviosaError(e, 'REQUEST_TIMEOUT'));
  });

  it('retries a read through 503 and 429 (honouring Retry-After), then succeeds', async () => {
    let n = 0;
    const { fetchImpl, calls } = api({
      '/balances': () => {
        n++;
        if (n === 1) return json({ error: 'down' }, 503);
        if (n === 2) return json({ error: 'slow' }, 429, { 'Retry-After': '0' });
        return json({ success: true, chains: {}, lending: {}, prices: {} });
      },
    });
    const lv = new Leviosa({ fetch: fetchImpl, retries: 2 });
    await expect(lv.balances(account.address)).resolves.toMatchObject({ chains: {} });
    expect(calls.filter((c) => c.path === '/balances')).toHaveLength(3);
  });

  it('reports exhausted 5xx as SERVER_ERROR with the status, not as data', async () => {
    const { fetchImpl } = api({ '/merkl/claimable': () => json({ error: 'boom' }, 502) });
    const lv = new Leviosa({ fetch: fetchImpl, retries: 1 });
    const err = await lv.merklClaimable(account.address).catch((e) => e);
    expect(isLeviosaError(err, 'SERVER_ERROR')).toBe(true);
    expect((err as LeviosaError).details?.status).toBe(502);
  });

  it('cancels mid-request through the AbortSignal', async () => {
    const ctrl = new AbortController();
    const fetchImpl = ((_url: string, init?: RequestInit) =>
      new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))))) as typeof fetch;
    const lv = new Leviosa({ fetch: fetchImpl });
    const pending = lv.balances(account.address, { signal: ctrl.signal });
    ctrl.abort();
    await expect(pending).rejects.toSatisfy((e) => isLeviosaError(e, 'ABORTED'));
  });
});

describe('idempotent submission', () => {
  const action = () => toTurn({ success: true, proposal }, 'send 10 USDC').action!;

  it('retries a submission whose answer was lost with the SAME key — one execution, one result', async () => {
    let executed = 0;
    let firstKey: string | undefined;
    const { fetchImpl, calls } = api({
      ...signedIn(),
      '/supertx/execute': (_b, h) => {
        const key = h['Idempotency-Key'];
        if (!firstKey) {
          // The server accepts and executes, but the connection dies before the answer arrives.
          firstKey = key;
          executed++;
          return 'drop';
        }
        // A real backend answers a repeated key from its record instead of executing again.
        return key === firstKey ? json({ success: true, supertxHash: '0xonce' }) : (executed++, json({ success: true, supertxHash: '0xtwice' }));
      },
    });
    const lv = new Leviosa({ fetch: fetchImpl, signer: fromViemAccount(account) });
    const res = await lv.execute(action(), { wait: false });
    expect(res.supertxHash).toBe('0xonce');
    expect(executed).toBe(1);
    const keys = calls.filter((c) => c.path === '/supertx/execute').map((c) => c.headers['Idempotency-Key']);
    expect(keys).toHaveLength(2);
    expect(new Set(keys).size).toBe(1);
  });

  it('gives up as SUBMIT_UNKNOWN, and a later re-run of the same action reuses the key', async () => {
    let up = false;
    const { fetchImpl, calls } = api({
      ...signedIn(),
      '/supertx/execute': () => (up ? json({ success: true, supertxHash: '0xfirst' }) : 'drop'),
    });
    const lv = new Leviosa({ fetch: fetchImpl, signer: fromViemAccount(account), retries: 1 });
    const a = action();
    const err = await lv.execute(a, { wait: false }).catch((e) => e);
    expect(isLeviosaError(err, 'SUBMIT_UNKNOWN')).toBe(true);

    up = true;
    await lv.execute(a, { wait: false });
    const keys = new Set(calls.filter((c) => c.path === '/supertx/execute').map((c) => c.headers['Idempotency-Key']));
    expect(keys.size).toBe(1);
  });

  it('uses a fresh key for a different action', async () => {
    const { fetchImpl, calls } = api({ ...signedIn(), '/supertx/execute': () => json({ success: true, supertxHash: '0x1' }) });
    const lv = new Leviosa({ fetch: fetchImpl, signer: fromViemAccount(account) });
    await lv.execute(action(), { wait: false });
    await lv.execute(action(), { wait: false });
    const keys = calls.filter((c) => c.path === '/supertx/execute').map((c) => c.headers['Idempotency-Key']);
    expect(keys[0]).not.toBe(keys[1]);
  });

  it('a conversation marks a lost submission "unknown", not "failed"', async () => {
    const { fetchImpl } = api({ ...signedIn(), '/supertx/execute': () => 'drop' });
    const lv = new Leviosa({ fetch: fetchImpl, signer: fromViemAccount(account), retries: 0 });
    const chat = lv.conversation();
    const a = action();
    await chat.execute(a, { wait: false }).catch(() => undefined);
    expect(chat.stateOf(a.id)?.status).toBe('unknown');
    chat.dispose();
  });
});

describe('signer errors', () => {
  it('a wallet failure that merely mentions "cancel" is a SIGNER_ERROR, not a rejection', async () => {
    expect(isUserRejection(new Error('Cannot cancel: the device is locked'))).toBe(false);
    expect(isUserRejection({ code: 4001, message: 'x' })).toBe(true);
    expect(isUserRejection(new Error('User rejected the request.'))).toBe(true);

    const { fetchImpl } = api(signedIn());
    const broken = { ...fromViemAccount(account), signMessage: async () => { throw new Error('Ledger: device locked, cancel and retry'); } };
    const lv = new Leviosa({ fetch: fetchImpl, signer: broken });
    await expect(lv.connect()).rejects.toSatisfy((e) => isLeviosaError(e, 'SIGNER_ERROR'));
  });
});
