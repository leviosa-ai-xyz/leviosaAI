import { describe, expect, it } from 'vitest';
import { encode } from '@msgpack/msgpack';
import { keccak256, recoverTypedDataAddress } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { Hyperliquid, actionHash, agentTypedData, buildXyzOrderAction, msgpackEncode } from './hyperliquid.js';
import { Leviosa } from './leviosa.js';
import { fromViemAccount } from './signer.js';
import { toTurn } from './turn.js';
import type { XyzOrderData } from './types.js';

/** The reference: what leviosa-llm (and Hyperliquid's own SDKs) hash. */
function referenceHash(action: object, nonce: number) {
  const a = encode(action);
  const buf = new Uint8Array(a.length + 9);
  buf.set(a);
  new DataView(buf.buffer).setBigUint64(a.length, BigInt(nonce));
  return keccak256(buf);
}

const base: XyzOrderData = { shortName: 'SKHX', isBuy: true, size: '0.42', price: '612.5', leverage: 3, isMarket: true, description: 'SK하이닉스 3x 롱', markPx: '600' };

const actions: [string, object][] = [
  ['market open', buildXyzOrderAction(110_027, base)],
  ['open with TP/SL', buildXyzOrderAction(110_027, { ...base, tp: '700', sl: '550.25' })],
  ['conditional entry', buildXyzOrderAction(110_049, { ...base, entryTrigger: { triggerPx: '540', tpsl: 'sl' } })],
  ['close', buildXyzOrderAction(110_003, { ...base, isBuy: false, isClose: true, reduceOnly: true })],
  ['cancel', { type: 'cancel', cancels: [{ a: 110_027, o: 123_456_789_012 }, { a: 3, o: 7 }] }],
  ['leverage', { type: 'updateLeverage', asset: 110_027, isCross: false, leverage: 3 }],
];

describe('Hyperliquid action hashing', () => {
  it.each(actions)('matches @msgpack/msgpack byte-for-byte: %s', (_, action) => {
    expect(Buffer.from(msgpackEncode(action)).toString('hex')).toBe(Buffer.from(encode(action)).toString('hex'));
    const nonce = 1_790_000_000_123;
    expect(actionHash(action, nonce)).toBe(referenceHash(action, nonce));
  });

  it('encodes long strings and maps past the fix* limits', () => {
    const v = { s: 'x'.repeat(40), big: 'y'.repeat(300), arr: Array.from({ length: 20 }, (_, i) => i * 1000), neg: [-1, -100, -40000] };
    expect(Buffer.from(msgpackEncode(v))).toEqual(Buffer.from(encode(v)));
  });

  it('attaches TP/SL only to a plain opening order', () => {
    const withTp = buildXyzOrderAction(1, { ...base, tp: '700' });
    expect(withTp.grouping).toBe('normalTpsl');
    expect(withTp.orders).toHaveLength(2);
    expect(buildXyzOrderAction(1, { ...base, tp: '700', isClose: true }).orders).toHaveLength(1);
    const trig = buildXyzOrderAction(1, { ...base, tp: '700', entryTrigger: { triggerPx: '540', tpsl: 'sl' } });
    expect(trig.orders).toHaveLength(1);
    expect(trig.orders[0]).toMatchObject({ p: '540', t: { trigger: { isMarket: true, triggerPx: '540', tpsl: 'sl' } } });
  });
});

describe('xyz execution', () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const token = `${btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).replace(/=+$/, '')}.sig`;

  function fake() {
    const exchange: any[] = [];
    const api: string[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      const u = new URL(url);
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      const ok = (b: unknown) => new Response(JSON.stringify(b), { headers: { 'Content-Type': 'application/json' } });
      if (u.host === 'hl.test') {
        if (u.pathname === '/exchange') {
          exchange.push(body);
          if (body.action.type === 'cancel') return ok({ status: 'ok', response: { type: 'cancel', data: { statuses: body.action.cancels.map(() => 'success') } } });
          return ok({ status: 'ok', response: { type: 'order', data: { statuses: [{ filled: { oid: 77, totalSz: '0.42', avgPx: '611.9' } }] } } });
        }
        if (body.type === 'perpDexs') return ok([null, { name: 'xyz' }]);
        if (body.type === 'metaAndAssetCtxs') return ok([{ universe: [{ name: 'xyz:TSLA', szDecimals: 3, maxLeverage: 10 }, { name: 'xyz:SKHX', szDecimals: 2, maxLeverage: 5 }] }, [{ markPx: '250' }, { markPx: '600' }]]);
        if (body.type === 'openOrders') return ok(body.dex === 'xyz' ? [{ coin: 'xyz:SKHX', oid: 5 }, { coin: 'xyz:TSLA', oid: 6 }] : [{ coin: 'BTC', oid: 9 }]);
      }
      api.push(u.pathname);
      if (u.pathname === '/api/auth/nonce') return ok({ message: 'sign in' });
      if (u.pathname === '/api/auth/verify') return ok({ token });
      if (u.pathname === '/api/hypercore/leverage-prepare') return ok({ success: true, typedData: agentTypedData(`0x${'11'.repeat(32)}`), nonce: 1, action: {} });
      if (u.pathname === '/api/hypercore/leverage-submit') return ok({ success: true });
      if (u.pathname === '/api/hypercore/send-asset-prepare') return ok({ success: true, typedData: agentTypedData(`0x${'22'.repeat(32)}`), nonce: 2, action: { type: 'sendAsset' } });
      if (u.pathname === '/api/hypercore/send-asset-submit') return ok({ success: true });
      return ok({ success: false, error: `no route ${u.pathname}` });
    }) as typeof fetch;
    const lv = new Leviosa({ apiUrl: 'https://api.test', hyperliquidUrl: 'https://hl.test', fetch: fetchImpl, signer: fromViemAccount(account) });
    return { lv, exchange, api };
  }

  it('resolves the asset at runtime, sets leverage, and submits an order the user signed', async () => {
    const { lv, exchange, api } = fake();
    const action = toTurn({ success: true, xyzOrder: { ...base, tp: '700' } }, 'x').action!;
    expect(action.kind).toBe('xyz-order');

    const res = await lv.execute(action);
    expect(res).toMatchObject({ kind: 'xyz-order', fill: { status: 'filled', oid: 77, avgPx: '611.9' }, orderId: '77' });
    expect(api).toContain('/api/hypercore/leverage-submit');

    const sent = exchange[0];
    expect(sent.action.orders[0].a).toBe(110_001); // perpDexIndex 1, SKHX at index 1
    const signer = await recoverTypedDataAddress({
      ...(agentTypedData(actionHash(sent.action, sent.nonce)) as any),
      types: { Agent: agentTypedData('0x00').types.Agent },
      signature: `${sent.signature.r}${sent.signature.s.slice(2)}${sent.signature.v.toString(16)}`,
    });
    expect(signer).toBe(account.address);
  });

  it('cancels only the named market’s open orders', async () => {
    const { lv, exchange } = fake();
    const action = toTurn({ success: true, xyzCancelOrder: { shortName: 'SKHX', isCoin: false, assetIndex: 0, displayName: 'SK하이닉스' } }, 'x').action!;
    const res = await lv.execute(action);
    expect(res.cancelled).toEqual([5]);
    expect(exchange[0].action).toEqual({ type: 'cancel', cancels: [{ a: 110_001, o: 5 }] });
  });

  it('moves collateral and hands back the request to retry', async () => {
    const { lv } = fake();
    const action = toTurn({ success: true, xyzSendAsset: { amount: '25', reason: '담보 부족', followUpMessage: 'SK하이닉스 3배 롱 8달러' } }, 'x').action!;
    expect(lv.check(action)).toEqual({ ok: true });
    const res = await lv.execute(action);
    expect(res.followUpMessage).toBe('SK하이닉스 3배 롱 8달러');
  });

  it('applies maxLeverage to stock perps', () => {
    const { lv } = fake();
    const strict = new Leviosa({ apiUrl: 'https://api.test', policy: { maxLeverage: 2 } });
    const action = toTurn({ success: true, xyzOrder: base }, 'x').action!;
    expect(strict.check(action)).toMatchObject({ ok: false, reason: 'LEVERAGE_CAP' });
    expect(lv.check(action).ok).toBe(true);
  });

  it('reports Hyperliquid order errors in plain words', () => {
    expect(() => Hyperliquid.parseOrder({ status: 'ok', response: { data: { statuses: [{ error: 'Insufficient margin to place order.' }] } } })).toThrow('Insufficient margin.');
  });
});
