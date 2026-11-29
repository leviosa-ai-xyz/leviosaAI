import { describe, expect, it } from 'vitest';
import { Leviosa } from './leviosa.js';
import { INTENTS, canonicalIntent } from './intents.js';
import { checkPolicy } from './policy.js';
import { toTurn } from './turn.js';
import { isLeviosaError } from './errors.js';

const json = (b: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(b), { status, headers: { 'Content-Type': 'application/json', ...headers } });

describe('partner API key', () => {
  it('sends the publishable key on every API request', async () => {
    const seen: (string | null)[] = [];
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      seen.push((init?.headers as Record<string, string>)['X-Leviosa-Key'] ?? null);
      return json({ success: true, message: 'ok' });
    }) as typeof fetch;
    const lv = new Leviosa({ apiUrl: 'https://api.test', apiKey: 'pk_test_abc', fetch: fetchImpl });
    await lv.ping();
    await lv.ask('hi');
    expect(seen.length).toBeGreaterThanOrEqual(2);
    expect(seen.every((k) => k === 'pk_test_abc')).toBe(true);
  });

  it('refuses a secret key in the client', () => {
    expect(() => new Leviosa({ apiUrl: 'https://api.test', apiKey: 'sk_live_x' })).toThrow(/secret key/);
  });

  it('maps partner refusals to their own codes, without retrying', async () => {
    let calls = 0;
    const make = (res: () => Response) =>
      new Leviosa({ apiUrl: 'https://api.test', apiKey: 'pk_test_x', locale: 'ko', fetch: (async () => (calls++, res())) as unknown as typeof fetch });

    calls = 0;
    await expect(make(() => json({ success: false, code: 'INVALID_API_KEY' }, 401)).ask('hi')).rejects.toSatisfy((e) => isLeviosaError(e, 'INVALID_API_KEY'));
    expect(calls).toBe(1); // no fallback, no sign-in retry

    await expect(make(() => json({ success: false, code: 'ORIGIN_NOT_ALLOWED' }, 403)).ask('hi')).rejects.toSatisfy((e) => isLeviosaError(e, 'ORIGIN_NOT_ALLOWED'));

    const err = await make(() => json({ success: false, code: 'RATE_LIMITED' }, 429, { 'Retry-After': '12' }))
      .ask('hi')
      .catch((e) => e);
    expect(isLeviosaError(err, 'RATE_LIMITED')).toBe(true);
    expect(err.details).toEqual({ retryAfterSec: 12 });
    expect(err.message).toContain('12초');
  });
});

describe('refusals are never rendered as answers', () => {
  it('a 401 without a wallet throws NO_SIGNER instead of becoming a chat reply', async () => {
    const fetchImpl = (async () => json({ success: false, code: 'AUTH_REQUIRED', error: 'authentication required' }, 401)) as unknown as typeof fetch;
    const lv = new Leviosa({ apiUrl: 'https://api.test', apiKey: 'pk_test_x', fetch: fetchImpl });
    await expect(lv.ask('hi')).rejects.toSatisfy((e) => isLeviosaError(e, 'NO_SIGNER'));
  });
});

describe('intent names', () => {
  const proposal = (intent: string) =>
    toTurn({ success: true, proposal: { id: 'p', intent: { intent, asset: 'USDC', amount: '1' }, steps: [{ step: 1, chain: '8453', to: '0x1', calldata: '0x', value: '0', description: '' }], totalSteps: 1, estimatedGas: '0', createdAt: '' } }, 'x').action!;

  it('folds every backend alias to its canonical name', () => {
    expect(canonicalIntent('send')).toBe(INTENTS.transfer);
    expect(canonicalIntent('cross_chain_transfer')).toBe(INTENTS.bridge);
    expect(canonicalIntent('아베 출금')).toBe(INTENTS.aaveWithdraw);
    expect(canonicalIntent('Morpho Supply')).toBe(INTENTS.morphoDeposit);
    expect(canonicalIntent('something_new')).toBe('something_new');
  });

  it('a policy written with canonical names holds for aliases', () => {
    const policy = { allowIntents: [INTENTS.transfer] };
    expect(checkPolicy(proposal('send'), policy).ok).toBe(true);
    expect(checkPolicy(proposal('send_token'), policy).ok).toBe(true);
    expect(checkPolicy(proposal('transfer_to_chain'), policy).ok).toBe(false);
    expect(checkPolicy(proposal('모르포 넣기'), { blockIntents: [INTENTS.morphoDeposit] }).ok).toBe(false);
  });
});
