import { describe, expect, it } from 'vitest';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { Leviosa } from './leviosa.js';
import { fromViemAccount } from './signer.js';
import { checkPolicy } from './policy.js';
import { readEvents } from './stream.js';
import { toTurn } from './turn.js';
import { isLeviosaError } from './errors.js';
import type { GenerateResult, Proposal, SupertxAction } from './types.js';

const proposal: Proposal = {
  id: 'p1',
  intent: { intent: 'bridge', asset: 'USDC', amount: '10', sourceChain: 'Base', targetChain: 'Arbitrum' },
  steps: [
    { step: 1, chain: '8453', to: '0x1', calldata: '0x', value: '0', description: 'bridge' },
    { step: 2, chain: 'Arbitrum', to: '0x2', calldata: '0x', value: '0', description: 'receive' },
  ],
  totalSteps: 2,
  estimatedGas: '0',
  createdAt: '2026-09-27T00:00:00Z',
};

const sse = (...frames: unknown[]) =>
  new Response(
    new ReadableStream<Uint8Array>({
      start(c) {
        const text = frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join('');
        // Split mid-frame so the reader has to carry a partial line over.
        const bytes = new TextEncoder().encode(text);
        c.enqueue(bytes.slice(0, 7));
        c.enqueue(bytes.slice(7));
        c.close();
      },
    }),
    { headers: { 'Content-Type': 'text/event-stream' } },
  );

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** A tiny fake of the Leviosa API: routes by path, records every call. */
function fakeApi(routes: Record<string, (body: any) => Response | Promise<Response>>) {
  const calls: { path: string; body: any; auth: string | null }[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname.replace(/^\/api/, '');
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ path, body, auth: (init?.headers as Record<string, string> | undefined)?.Authorization ?? null });
    const handler = routes[path];
    if (!handler) return json({ error: `no route ${path}` }, 404);
    return handler(body);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const futureToken = () => `${btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).replace(/=+$/, '')}.sig`;

describe('toTurn', () => {
  it('turns proposals into one executable SuperTx action with resolved chain ids', () => {
    const turn = toTurn({ success: true, message: 'ok', proposal }, 'USDC 10 아비트럼으로');
    expect(turn.action?.kind).toBe('supertx');
    const a = turn.action as SupertxAction;
    expect(a.chainIds).toEqual([8453, 42161]);
    expect(a.request).toBe('USDC 10 아비트럼으로');
    expect(a.title).toBe('bridge 10 USDC');
  });

  it('maps every wallet card to an action and flags only exchange deposits', () => {
    expect(toTurn({ success: true, bridge2Deposit: { amount: '10', amountWei: '10000000', deadline: 0, bridge2Address: '0x2df1c51e09aecf9cacb7bc98cb1742757f163df7', usdcAddress: '0xaf88d065e77c8cc2239327c5edb3a432268e5831' } }, 'x').action?.kind).toBe('bridge2-deposit');
    expect(toTurn({ success: true, proposal: { ...proposal, intent: { intent: 'hypercore_deposit', amount: '5', asset: 'USDC' } } }, 'x').action?.kind).toBe('hypercore-deposit');
    expect(toTurn({ success: true, merklClaim: { chains: [], hasUnclaimed: false } }, 'x').action).toBeUndefined();
    expect(toTurn({ success: true, bithumbDeposit: { inputAmountDisplay: '10', sourceChainName: 'Base' } } as never, 'x').unsupported).toBe('exchange-deposit');
  });

  it('never surfaces prediction-market cards', () => {
    const r: GenerateResult = { success: true, actionCards: [{ type: 'prediction', title: 't', yesPercent: 1, noPercent: 99, action: 'a' }] };
    expect(toTurn(r, 'x').actionCards).toBeUndefined();
  });
});

describe('checkPolicy', () => {
  const action = toTurn({ success: true, proposal }, 'x').action!;

  it('passes without a policy', () => expect(checkPolicy(action, undefined).ok).toBe(true));

  it('caps stablecoin amounts', () => {
    expect(checkPolicy(action, { maxAmountUsd: 5 })).toMatchObject({ ok: false, reason: 'AMOUNT_CAP' });
    expect(checkPolicy(action, { maxAmountUsd: 50 }).ok).toBe(true);
  });

  it('refuses amounts it cannot prove when a cap is set', () => {
    const all = toTurn({ success: true, proposal: { ...proposal, intent: { ...proposal.intent, amount: '전액' } } }, 'x').action!;
    expect(checkPolicy(all, { maxAmountUsd: 50 })).toMatchObject({ ok: false, reason: 'AMOUNT_UNKNOWN' });
  });

  it('enforces the intent allowlist', () => {
    expect(checkPolicy(action, { allowIntents: ['transfer'] })).toMatchObject({ ok: false, reason: 'INTENT_NOT_ALLOWED' });
  });
});

describe('readEvents', () => {
  it('reassembles frames split across reads and skips junk', async () => {
    const res = sse({ type: 'chunk', text: '안녕' }, { type: 'unknown' }, { type: 'done' });
    const out = [];
    for await (const e of readEvents(res.body!)) out.push(e.type);
    expect(out).toEqual(['chunk', 'done']);
  });
});

describe('Leviosa', () => {
  const account = privateKeyToAccount(generatePrivateKey());

  it('streams an answer without a wallet', async () => {
    const { fetchImpl } = fakeApi({ '/generate/stream': () => sse({ type: 'chunk', text: '솔라나는 ' }, { type: 'chunk', text: 'L1입니다' }, { type: 'done' }) });
    const lv = new Leviosa({ apiUrl: 'https://api.test', fetch: fetchImpl });
    const deltas: string[] = [];
    const turn = await lv.ask('솔라나 뭐야', { onText: (d) => deltas.push(d) });
    expect(turn.text).toBe('솔라나는 L1입니다');
    expect(deltas).toHaveLength(2);
  });

  it('falls back to the plain endpoint when the stream fails', async () => {
    const { fetchImpl } = fakeApi({
      '/generate/stream': () => json({}, 502),
      '/generate': () => json({ success: true, message: 'fallback', proposal }),
    });
    const turn = await new Leviosa({ apiUrl: 'https://api.test', fetch: fetchImpl }).ask('x');
    expect(turn.text).toBe('fallback');
    expect(turn.action?.kind).toBe('supertx');
  });

  it('signs in, then quotes → signs → submits → polls a SuperTx', async () => {
    const token = futureToken();
    const { fetchImpl, calls } = fakeApi({
      '/auth/nonce': () => json({ message: 'Sign in to Leviosa\nnonce: 1' }),
      '/auth/verify': () => json({ token }),
      '/supertx/quote': (b) =>
        b.authorizations
          ? json({ success: true, feeUsd: '0.42', quote: { payloadToSign: [{ hashToSign: '0x' + 'ab'.repeat(32) }] } })
          : json({ success: true, needsAuthorization: true, authorizations: [{ address: '0x00000000383e8cbe298514674ea60ee1d1de50ac', chainId: 8453, nonce: 0 }] }),
      '/supertx/execute': () => json({ success: true, supertxHash: '0xhash' }),
      '/supertx/status': () => json({ success: true, transactionStatus: 'MINED_SUCCESS', explorerLinks: ['https://x'] }),
    });
    const lv = new Leviosa({ apiUrl: 'https://api.test', fetch: fetchImpl, signer: fromViemAccount(account) });
    const action = toTurn({ success: true, proposal }, 'USDC 10 아비트럼으로').action!;

    const stages: string[] = [];
    const res = await lv.execute(action, { onStatus: (s) => stages.push(s.stage), confirm: () => true });

    expect(res).toMatchObject({ kind: 'supertx', status: 'confirmed', supertxHash: '0xhash', explorerLinks: ['https://x'] });
    // Consecutive repeats are poll updates (explorer links arriving); the order is what matters.
    expect(stages.filter((s, i) => s !== stages[i - 1])).toEqual(['quoting', 'authorizing', 'quoting', 'signing', 'submitting', 'pending', 'confirmed']);
    const exec = calls.find((c) => c.path === '/supertx/execute')!;
    expect(exec.auth).toBe(`Bearer ${token}`);
    expect(exec.body.signedQuote.payloadToSign[0].signature).toMatch(/^0x[0-9a-f]{130}$/);
    expect(calls.find((c) => c.path === '/supertx/quote' && c.body.authorizations)!.body.authorizations[0]).toHaveProperty('yParity');
  }, 15_000);

  it('stops before signing when confirm returns false', async () => {
    const { fetchImpl, calls } = fakeApi({});
    const lv = new Leviosa({ apiUrl: 'https://api.test', fetch: fetchImpl, signer: fromViemAccount(account) });
    const action = toTurn({ success: true, proposal }, 'x').action!;
    await expect(lv.execute(action, { confirm: () => false })).rejects.toSatisfy((e) => isLeviosaError(e, 'NOT_CONFIRMED'));
    expect(calls).toHaveLength(0);
  });

  it('blocks on policy before asking for a signature', async () => {
    const { fetchImpl, calls } = fakeApi({});
    const lv = new Leviosa({ apiUrl: 'https://api.test', fetch: fetchImpl, signer: fromViemAccount(account), policy: { maxAmountUsd: 1 } });
    const action = toTurn({ success: true, proposal }, 'x').action!;
    await expect(lv.execute(action)).rejects.toSatisfy((e) => isLeviosaError(e, 'POLICY_BLOCKED'));
    expect(calls).toHaveLength(0);
  });
});

describe('Conversation', () => {
  it('keeps the transcript, sends history, and tracks action state', async () => {
    const { fetchImpl, calls } = fakeApi({
      '/generate/stream': (b) =>
        b.message === '안녕' ? sse({ type: 'chunk', text: '안녕하세요' }, { type: 'done' }) : sse({ type: 'action', result: { success: true, message: '준비했어요', proposal } }, { type: 'done' }),
    });
    const lv = new Leviosa({ apiUrl: 'https://api.test', fetch: fetchImpl, policy: { maxAmountUsd: 1 } });
    const chat = lv.conversation();
    let changes = 0;
    chat.subscribe(() => changes++);

    await chat.send('안녕');
    const turn = await chat.send('USDC 10 아비트럼으로');

    expect(chat.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(calls[1]!.body.history).toEqual([
      { role: 'user', text: '안녕' },
      { role: 'model', text: '안녕하세요' },
    ]);
    expect(chat.stateOf(turn.action!.id)?.status).toBe('pending');
    expect(changes).toBeGreaterThan(4);

    await expect(chat.execute(turn)).rejects.toSatisfy((e) => isLeviosaError(e, 'POLICY_BLOCKED'));
    expect(chat.stateOf(turn.action!.id)).toMatchObject({ status: 'failed', error: { code: 'POLICY_BLOCKED' } });
  });
});
