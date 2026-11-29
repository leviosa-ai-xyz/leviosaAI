import { describe, expect, it } from 'vitest';
import { decodeFunctionData, encodeAbiParameters, encodeEventTopics, type Hex } from 'viem';
import { positionManagerAbi, settleManagerAbi } from './abi.js';
import { parseCallPutFeed, OptionsFeedError, type OptionsAsset } from './feed.js';
import { CALLPUT_CONTRACTS } from './giwa.js';
import { decodePositionId, idWord, parseLegId } from './ids.js';
import { candidateSpreads, findSpread, orderForBudget, quoteSpread, spreadBid, spreadPayoff } from './spreads.js';
import { approveUsdcCall, openSpreadCall, settleSpreadCall } from './tx.js';
import { requestKeyFrom } from './read.js';

const EXPIRY = 1_795_593_600; // 2026-11-25 08:00 UTC
const NOW = (EXPIRY - 3600) * 1000;

/** A leg id the way CallPut packs it: index · expiry · strike. */
const legId = (index: number, strike: number) => idWord((BigInt(index) << 240n) | (BigInt(EXPIRY) << 200n) | (BigInt(strike) << 152n));

const row = (index: number, strike: number, mark: number, extra: Record<string, unknown> = {}) => ({
  optionId: legId(index, strike),
  strikePrice: strike,
  markPrice: mark,
  riskPremiumRateForBuy: 0.05,
  riskPremiumRateForSell: 0.04,
  markIv: 0.8,
  delta: 0.5,
  isOptionAvailable: true,
  expiry: EXPIRY,
  ...extra,
});

function feed(overrides: Record<string, unknown> = {}) {
  return {
    timestamp: NOW - 10_000,
    data: {
      spotIndices: { ETH: 1700, META: 590 },
      market: {
        ETH: {
          expiries: [EXPIRY],
          options: {
            [EXPIRY]: {
              call: [row(2, 1600, 110), row(2, 1700, 45), row(2, 1800, 12), row(2, 1900, 2, { isOptionAvailable: false })],
              put: [row(2, 1500, 4), row(2, 1600, 18), row(2, 1700, 44)],
            },
          },
        },
        // Listed in the feed but not on GIWA's index: left out.
        META: { expiries: [], options: {} },
      },
      ...overrides,
    },
  };
}

describe('ids', () => {
  it('reads a leg id', () => {
    expect(parseLegId(BigInt('0x0002006b07e7000000000006a400000000000000000000000000000000000000'))).toEqual({ index: 2, expiry: 1_795_680_000, strike: 1700 });
  });

  it('reads a position id from a real GIWA settlement', () => {
    const d = decodePositionId(3536579120706835377666784522598740656113353004742301668367673870543486976n);
    expect(d.symbol).toBe('ETH');
    expect(d.index).toBe(2);
    expect(d.pairStrike).toBeGreaterThan(0);
  });
});

describe('parseCallPutFeed', () => {
  it('keeps available legs of GIWA underlyings, by strike', () => {
    const board = parseCallPutFeed(feed(), NOW);
    expect(board.assets.map((a) => a.symbol)).toEqual(['ETH']);
    const e = board.assets[0]!.expiries[0]!;
    expect(e.calls.map((l) => l.strike)).toEqual([1600, 1700, 1800]);
    expect(e.puts.map((l) => l.strike)).toEqual([1500, 1600, 1700]);
    expect(e.calls[0]!.iv).toBe(80);
  });

  it('refuses a stale feed', () => {
    expect(() => parseCallPutFeed(feed(), NOW + 10 * 60_000)).toThrow(OptionsFeedError);
  });

  it('refuses a leg whose id names another strike', () => {
    const bad = feed();
    bad.data.market.ETH.options[EXPIRY]!.call[1]!.strikePrice = 1750;
    expect(() => parseCallPutFeed(bad, NOW)).toThrow(/encodes/);
  });

  it('drops expiries already past', () => {
    expect(parseCallPutFeed(feed(), (EXPIRY + 60) * 1000 - 20_000, Infinity).assets).toEqual([]);
  });
});

describe('spreads', () => {
  const board = parseCallPutFeed(feed(), NOW);
  const eth = board.assets[0] as OptionsAsset;
  const calls = eth.expiries[0]!.calls;

  it('prices a bought call spread with the worse premium and the capped fee', () => {
    const q = quoteSpread(eth, EXPIRY, 'up', calls[1]!, calls[2]!)!;
    expect(q.mark).toBe(33);
    expect(q.price).toBeCloseTo(33 * 1.05);
    expect(q.fee).toBeCloseTo(Math.min(1700 * 0.0003, 33 * 1.05 * 0.125));
    expect(q.payout).toBe(100);
    expect(q.breakeven).toBeCloseTo(1700 + q.cost);
  });

  it('refuses legs in the wrong order or too cheap a spread', () => {
    expect(quoteSpread(eth, EXPIRY, 'up', calls[2]!, calls[1]!)).toBeNull();
    const puts = eth.expiries[0]!.puts;
    // 1600 − 1500 put spread marks 14: fine. 1500 alone cannot be the bought put of a lower one.
    expect(quoteSpread(eth, EXPIRY, 'down', puts[1]!, puts[0]!)).not.toBeNull();
    expect(quoteSpread(eth, EXPIRY, 'down', puts[0]!, puts[1]!)).toBeNull();
  });

  it('offers spreads near the spot for both views', () => {
    expect(candidateSpreads(eth, EXPIRY, 'up').map((q) => [q.long.strike, q.short.strike])).toEqual([
      [1700, 1800],
      [1600, 1700],
      [1600, 1800],
    ]);
    expect(candidateSpreads(eth, EXPIRY, 'down').every((q) => q.long.strike > q.short.strike)).toBe(true);
  });

  it('finds a spread again by its leg ids', () => {
    expect(findSpread(board, 'ETH', 'up', calls[1]!.id, calls[2]!.id)?.long.strike).toBe(1700);
    expect(findSpread(board, 'ETH', 'up', calls[1]!.id, legId(2, 9999))).toBeNull();
  });

  it('sizes to a budget without going over it', () => {
    const q = quoteSpread(eth, EXPIRY, 'up', calls[1]!, calls[2]!)!;
    const o = orderForBudget(q, 100)!;
    expect(o.maxLoss).toBeLessThanOrEqual(100);
    expect(o.maxLoss).toBeGreaterThan(99);
    expect(o.maxPayout).toBeCloseTo(o.size * 100);
    expect(orderForBudget(q, 0)).toBeNull();
  });

  it('values a held spread at the bid and at expiry', () => {
    expect(spreadBid(eth, EXPIRY, 'call', 1700, 1800)).toBeCloseTo(33 * 0.95);
    expect(spreadPayoff('call', 1700, 1800, 1750)).toBe(50);
    expect(spreadPayoff('call', 1700, 1800, 2000)).toBe(100);
    expect(spreadPayoff('put', 1700, 1600, 1750)).toBe(0);
  });
});

describe('calls', () => {
  it('encodes an open exactly as a real GIWA order did', () => {
    // 0x0961…2905 on GIWA Sepolia: an ETH 1700/1840 call spread, 3.118805 ETH asked, 99.999996 USDC in.
    const real = '0x4fd5f4af0000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000000000000000000200000000000000000000000000000000000000000000000000000000000000010000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000002006b07e7000000000006a4000000000000000000000000000000000000000002006b07e7000000000007300000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000100000000000000000000000000000000000000000000000000000000000000010000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000021c29290f3fed80000000000000000000000000000000000000000000000000000000000000002600000000000000000000000000000000000000000000000000000000005f5e0fc00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000100000000000000000000000079ad98fa252d64a9095f83cc6faf4243e0d01d48';
    const call = openSpreadCall({
      symbol: 'ETH',
      strategy: 'BuyCallSpread',
      longLegId: '0x0002006b07e7000000000006a400000000000000000000000000000000000000',
      shortLegId: '0x0002006b07e70000000000073000000000000000000000000000000000000000',
      sizeRaw: 3_118_805_000_000_000_000n,
      amountInRaw: 99_999_996n,
      executionFeeWei: 60_000_000_000_000n,
    });
    expect(call.to).toBe(CALLPUT_CONTRACTS.positionManager);
    expect(call.value).toBe(60_000_000_000_000n);
    expect(call.data).toBe(real);
  });

  it('approves the Controller for exactly the amount', () => {
    const call = approveUsdcCall(5_000_000n);
    expect(call.to).toBe(CALLPUT_CONTRACTS.usdc);
    expect(call.data.toLowerCase()).toContain(CALLPUT_CONTRACTS.controller.slice(2).toLowerCase());
  });

  it('settles to USDC with no swap floor, as GIWA settlements do', () => {
    const id = 3536579120706835377666784522598740656113353004742301668367673870543486976n;
    const { args } = decodeFunctionData({ abi: settleManagerAbi, data: settleSpreadCall(id).data });
    expect(args).toEqual([[CALLPUT_CONTRACTS.usdc], 2, id, 0n, false]);
  });

  it('finds the request key in a receipt, for this wallet only', () => {
    const account = '0x82E62F980b8c3CfDd917703479E8A788E8309239';
    const key = `0x${'ab'.repeat(32)}` as Hex;
    const topics = encodeEventTopics({ abi: positionManagerAbi, eventName: 'GenerateRequestKey', args: { account, key, isOpen: true } });
    const log = { address: CALLPUT_CONTRACTS.positionManager, data: encodeAbiParameters([], []), topics };
    expect(requestKeyFrom([log], account)).toEqual({ key, isOpen: true });
    expect(requestKeyFrom([log], CALLPUT_CONTRACTS.controller)).toBeNull();
  });
});
