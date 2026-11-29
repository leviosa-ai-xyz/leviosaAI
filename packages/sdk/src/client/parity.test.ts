import { describe, expect, it } from 'vitest';
import { decodeFunctionData, erc20Abi } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { Leviosa } from './leviosa.js';
import { fromViemAccount, type TransactionRequest } from './signer.js';
import { toTurn } from './turn.js';
import { checkPolicy, outflowUsd } from './policy.js';
import { isLeviosaError } from './errors.js';
import { browserTokenStore } from './tokenStore.js';
import type { Action, FusionDepositData, Proposal } from './types.js';

const NEXUS = '0x00000000383e8cbe298514674ea60ee1d1de50ac';
const BRIDGE2 = '0x2df1c51e09aecf9cacb7bc98cb1742757f163df7';
const USDC_ARB = '0xaf88d065e77c8cc2239327c5edb3a432268e5831';
const token = () => `${btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).replace(/=+$/, '')}.sig`;
const ok = (b: unknown) => new Response(JSON.stringify(b), { headers: { 'Content-Type': 'application/json' } });

/** Fake backend: `routes` answer by path; every call is recorded. */
function setup(routes: Record<string, (body: any, n: number) => unknown>, opts: { send?: boolean; policy?: object } = {}) {
  const calls: { path: string; body: any }[] = [];
  const counts: Record<string, number> = {};
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname.replace(/^\/api/, '') + new URL(url).search;
    const key = path.split('?')[0]!;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ path, body });
    counts[key] = (counts[key] ?? 0) + 1;
    if (key === '/auth/nonce') return ok({ message: 'sign in' });
    if (key === '/auth/verify') return ok({ token: token() });
    if (key === '/supertx/status') return ok({ success: true, transactionStatus: 'MINED_SUCCESS', explorerLinks: ['https://x'] });
    const r = routes[key];
    return r ? ok(r(body, counts[key]!)) : ok({ success: false, error: `no route ${key}` });
  }) as typeof fetch;
  const sent: TransactionRequest[] = [];
  const account = privateKeyToAccount(generatePrivateKey());
  const signer = fromViemAccount(account, opts.send ? { sendTransaction: async (tx) => (sent.push(tx), `0x${'ab'.repeat(32)}`) } : {});
  const lv = new Leviosa({ apiUrl: 'https://api.test', fetch: fetchImpl, signer, policy: opts.policy as never });
  return { lv, calls, sent, account };
}

const quoteOk = { success: true, feeUsd: '0.3', quote: { payloadToSign: [{ hashToSign: `0x${'cd'.repeat(32)}` }] } };
const b2 = { amount: '10', amountWei: '10000000', deadline: 0, bridge2Address: BRIDGE2, usdcAddress: USDC_ARB };

describe('signing guards', () => {
  it('refuses to sign a 7702 authorization for an untrusted delegate', async () => {
    const { lv, calls } = setup({ '/supertx/bridge2-quote': () => ({ success: true, needsAuthorization: true, authorizations: [{ address: '0x' + '66'.repeat(20), chainId: 42161, nonce: 0 }] }) });
    const action = toTurn({ success: true, bridge2Deposit: b2 }, 'x').action!;
    await expect(lv.execute(action)).rejects.toSatisfy((e) => isLeviosaError(e, 'UNSAFE_REQUEST'));
    expect(calls.filter((c) => c.path === '/supertx/bridge2-quote')).toHaveLength(1); // never re-quoted with a signature
  });

  it('refuses a Bridge2 deposit to anything but the Bridge2 contract', async () => {
    const { lv, calls } = setup({});
    const action = toTurn({ success: true, bridge2Deposit: { ...b2, bridge2Address: '0x' + '77'.repeat(20) } }, 'x').action!;
    await expect(lv.execute(action)).rejects.toSatisfy((e) => isLeviosaError(e, 'UNSAFE_REQUEST'));
    expect(calls.some((c) => c.path.startsWith('/supertx'))).toBe(false);
  });

  it('refuses a HyperCore deposit to a non-system address', async () => {
    const { lv, sent } = setup({}, { send: true });
    const p: Proposal = { id: 'p', intent: { intent: 'hypercore_deposit', amount: '5', asset: 'USDC' }, steps: [{ step: 1, chain: '999', to: '0x' + '12'.repeat(20), calldata: '0x', value: '0', description: 'd' }], totalSteps: 1, estimatedGas: '0', createdAt: '' };
    await expect(lv.execute(toTurn({ success: true, proposal: p }, 'x').action!)).rejects.toSatisfy((e) => isLeviosaError(e, 'UNSAFE_REQUEST'));
    expect(sent).toHaveLength(0);
  });

  it('refuses a Merkl claim sent anywhere but the distributor', async () => {
    const { lv, sent } = setup({}, { send: true });
    const claim = { hasUnclaimed: true, chains: [{ chainId: 8453, chainName: 'Base', rewards: [], tx: { to: '0x' + '99'.repeat(20), calldata: '0x', chainId: 8453 } }] };
    await expect(lv.execute(toTurn({ success: true, merklClaim: claim }, 'x').action!)).rejects.toSatisfy((e) => isLeviosaError(e, 'UNSAFE_REQUEST'));
    expect(sent).toHaveLength(0);
  });
});

describe('Bridge2 deposit (Arbitrum → HyperCore)', () => {
  it('quotes a USDC.transfer to Bridge2, authorizes Nexus, signs and polls', async () => {
    const { lv, calls } = setup({
      '/supertx/bridge2-quote': (b) => (b.authorizations ? quoteOk : { success: true, needsAuthorization: true, authorizations: [{ address: NEXUS, chainId: 42161, nonce: 3 }] }),
      '/supertx/execute': () => ({ success: true, supertxHash: '0xb2' }),
    });
    const stages: string[] = [];
    const res = await lv.execute(toTurn({ success: true, bridge2Deposit: b2 }, 'x').action!, { onStatus: (s) => stages.push(s.stage) });
    expect(res).toMatchObject({ kind: 'bridge2-deposit', status: 'confirmed', supertxHash: '0xb2' });
    const q = calls.find((c) => c.path === '/supertx/bridge2-quote')!.body;
    expect(q.steps).toHaveLength(1);
    expect(q.steps[0]).toMatchObject({ chain: '42161', to: USDC_ARB, value: '0' });
    const { functionName, args } = decodeFunctionData({ abi: erc20Abi, data: q.steps[0].calldata });
    expect(functionName).toBe('transfer');
    expect(args).toEqual([expect.stringMatching(new RegExp(BRIDGE2, 'i')), 10_000_000n]);
    expect(stages).toContain('authorizing');
    expect(calls.find((c) => c.path === '/supertx/status')!.body.chainIds).toEqual([42161]);
  }, 15_000);
});

describe('Fusion bridge + deposit', () => {
  const fusion: FusionDepositData = {
    sourceChainName: 'Base', destChainName: 'Arbitrum', vaultName: 'Steakhouse USDC', inputAmount: '25.00', sourceChainId: 8453, destChainId: 42161,
    quoteParams: { ownerAddress: '0x0', sourceChainId: 8453, destChainId: 42161, sourceToken: '0xa', destToken: '0xb', vaultAddress: '0xc', inputAmount: '25000000' },
  };

  it('authorizes missing chains, re-quotes, personal_signs the hash and executes', async () => {
    const { lv, calls, account } = setup({
      '/fusion/bridge-deposit/quote': (b) =>
        b.authorizations
          ? { success: true, ready: { hashToSign: `0x${'ef'.repeat(32)}`, chainIds: [8453, 42161], __sdkQuote: { q: 1 }, display: { feeUsd: '0.5', expectedOutput: '24.40' } } }
          : { success: false, needsAuthorization: true, authorizations: [{ address: NEXUS, chainId: 42161, nonce: 0 }] },
      '/fusion/bridge-deposit/execute': () => ({ success: true, supertxHash: '0xf0' }),
    });
    const res = await lv.execute(toTurn({ success: true, fusionBridgeDeposit: fusion }, 'x').action!);
    expect(res).toMatchObject({ kind: 'fusion-deposit', status: 'confirmed', supertxHash: '0xf0', quote: { feeUsd: '0.5', expectedOutput: '24.40' } });
    const q2 = calls.filter((c) => c.path === '/fusion/bridge-deposit/quote')[1]!.body;
    expect(q2.ownerAddress).toBe(account.address); // the signer, never the backend's echo
    expect(Object.keys(q2.authorizations[0]).sort()).toEqual(['address', 'chainId', 'nonce', 'r', 's', 'yParity']);
    const ex = calls.find((c) => c.path === '/fusion/bridge-deposit/execute')!.body;
    expect(ex).toMatchObject({ chainIds: [8453, 42161], __sdkQuote: { q: 1 } });
    expect(ex.signature).toMatch(/^0x[0-9a-f]{130}$/);
  }, 15_000);
});

describe('plain transactions', () => {
  it('HyperCore deposit from HyperEVM is sent on chain 999 to the system address', async () => {
    const { lv, sent } = setup({}, { send: true });
    const sys = '0x2000000000000000000000000000000000000000';
    const p: Proposal = { id: 'p', intent: { intent: 'hypercore_deposit', amount: '5', asset: 'USDC' }, steps: [{ step: 1, chain: '999', to: sys, calldata: '0x1234', value: '0', description: 'd' }], totalSteps: 1, estimatedGas: '0', createdAt: '' };
    const res = await lv.execute(toTurn({ success: true, proposal: p }, 'x').action!);
    expect(sent).toEqual([{ chainId: 999, to: sys, data: '0x1234' }]);
    expect(res.txHashes).toHaveLength(1);
  });

  it('Merkl claims one tx per chain that has one', async () => {
    const { lv, sent } = setup({}, { send: true });
    const d = '0x3ef3d8ba38ebe18db133cec108f4d14ce00dd9ae';
    const claim = {
      hasUnclaimed: true,
      chains: [
        { chainId: 8453, chainName: 'Base', rewards: [], tx: { to: d, calldata: '0xaa', chainId: 8453 } },
        { chainId: 1, chainName: 'Ethereum', rewards: [], tx: null },
        { chainId: 42161, chainName: 'Arbitrum', rewards: [], tx: { to: d, calldata: '0xbb', chainId: 42161 } },
      ],
    };
    const res = await lv.execute(toTurn({ success: true, merklClaim: claim }, 'x').action!);
    expect(sent.map((t) => t.chainId)).toEqual([8453, 42161]);
    expect(res.txHashes).toHaveLength(2);
  });

  it('without sendTransaction the signer is reported unsupported, not silently skipped', async () => {
    const { lv } = setup({});
    const claim = { hasUnclaimed: true, chains: [{ chainId: 8453, chainName: 'Base', rewards: [], tx: { to: '0x3ef3d8ba38ebe18db133cec108f4d14ce00dd9ae', calldata: '0x', chainId: 8453 } }] };
    await expect(lv.execute(toTurn({ success: true, merklClaim: claim }, 'x').action!)).rejects.toSatisfy((e) => isLeviosaError(e, 'SIGNER_UNSUPPORTED'));
  });
});

describe('cost basis', () => {
  it('records a purchase after a confirmed buy', async () => {
    const purchase = { token: 'cbbtc', displaySymbol: 'BTC', costUsdc: 100, received: 0.001, chainId: '8453' };
    const { lv, calls } = setup({
      '/supertx/quote': () => quoteOk,
      '/supertx/execute': () => ({ success: true, supertxHash: '0xbuy' }),
      '/purchase/record': () => ({ success: true }),
    });
    const p: Proposal = { id: 'p', intent: { intent: 'swap', asset: 'USDC', targetAsset: 'cbBTC', amount: '100' }, steps: [{ step: 1, chain: '8453', to: '0x1', calldata: '0x', value: '0', description: 'buy' }], totalSteps: 1, estimatedGas: '0', createdAt: '', purchase };
    const res = await lv.execute(toTurn({ success: true, proposal: p }, 'BTC 100달러어치 사줘').action!);
    expect(calls.find((c) => c.path === '/purchase/record')!.body).toMatchObject({ ...purchase, txHash: '0xbuy' });
    expect(res.warnings).toBeUndefined();
  }, 15_000);
});

describe('policy: every value-moving action is capped', () => {
  const policy = { maxAmountUsd: 100 };
  const supertx = (asset: string, amount: string): Action =>
    toTurn({ success: true, proposal: { id: 'p', intent: { intent: 'transfer', asset, amount }, steps: [{ step: 1, chain: '8453', to: '0x1', calldata: '0x', value: '0', description: '' }], totalSteps: 1, estimatedGas: '0', createdAt: '' } }, 'x').action!;

  it('values non-stable assets at the given prices', () => {
    expect(checkPolicy(supertx('ETH', '1'), policy, { prices: { eth: 3000 } })).toMatchObject({ ok: false, reason: 'AMOUNT_CAP' });
    expect(checkPolicy(supertx('WETH', '0.01'), policy, { prices: { eth: 3000 } }).ok).toBe(true);
    expect(checkPolicy(supertx('ETH', '1'), policy)).toMatchObject({ ok: false, reason: 'AMOUNT_UNKNOWN' });
  });

  it('caps the margin of a perp open, never a close', () => {
    const open = { kind: 'perp-order', id: 'a', title: '', order: { typedData: {} as never, nonce: 1, action: { orders: [{ p: '100000' }] }, description: '', asset: 'BTC', assetIndex: 0, side: 'long', size: '0.01', leverage: 5 } } as Action;
    expect(outflowUsd(open)).toBe(200); // 0.01 × 100,000 ÷ 5
    expect(checkPolicy(open, policy)).toMatchObject({ ok: false, reason: 'AMOUNT_CAP' });
    const close = { ...open, order: { ...(open as { order: object }).order, isClose: true } } as Action;
    expect(checkPolicy(close, policy).ok).toBe(true);
  });

  it('caps Bridge2 and Fusion deposits by their USDC amount', () => {
    expect(checkPolicy(toTurn({ success: true, bridge2Deposit: { ...b2, amount: '150' } }, 'x').action!, policy).ok).toBe(false);
    const f = toTurn({ success: true, fusionBridgeDeposit: { quoteParams: { inputAmount: '50000000' } } as FusionDepositData }, 'x').action!;
    expect(outflowUsd(f)).toBe(50);
  });

  it('speaks Korean when asked', () => {
    expect(checkPolicy(supertx('USDC', '500'), policy, { locale: 'ko' })).toMatchObject({ message: expect.stringContaining('건당 한도') });
  });

  it('fetches prices before refusing a non-stable amount in execute', async () => {
    const { lv, calls } = setup({ '/balances': () => ({ success: true, address: '0x', chains: {}, totals: {}, prices: { eth: '3000' }, lending: {}, lendingTotal: '0' }) }, { policy });
    await expect(lv.execute(supertx('ETH', '1'))).rejects.toSatisfy((e) => isLeviosaError(e, 'POLICY_BLOCKED') && (e as { details?: { reason?: string } }).details?.reason === 'AMOUNT_CAP');
    expect(calls.some((c) => c.path.startsWith('/balances'))).toBe(true);
  });
});

describe('browserTokenStore', () => {
  it('persists across instances and survives broken storage', () => {
    const mem = new Map<string, string>();
    const storage = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k) } as Storage;
    browserTokenStore('k', storage).set({ address: '0xa', token: 't' });
    expect(browserTokenStore('k', storage).get()).toEqual({ address: '0xa', token: 't' });
    const broken = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); }, removeItem: () => undefined } as unknown as Storage;
    const s = browserTokenStore('k', broken);
    s.set({ address: '0xb', token: 'u' });
    expect(s.get()).toEqual({ address: '0xb', token: 'u' });
  });
});
