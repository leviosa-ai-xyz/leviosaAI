import { parseUnits } from 'viem';
import { CALLPUT_UNDERLYINGS, CALLPUT_USDC_DECIMALS, DEFAULT_MIN_SPREAD_VALUE, FEE_CAP_OF_PREMIUM, MIN_SPREAD_VALUE, OPEN_FEE_RATE, type UnderlyingSymbol } from './giwa.js';
import type { OptionLeg, OptionsAsset, OptionsBoard } from './feed.js';

/**
 * A view on the price, bought as a spread: "up" buys a call spread, "down" a
 * put spread. A bought spread costs a fixed premium up front and pays at most
 * the gap between its strikes at expiry; nothing more can be lost.
 */
export type Direction = 'up' | 'down';
export type SpreadStrategy = 'BuyCallSpread' | 'BuyPutSpread';

export const STRATEGY_OF: Record<Direction, SpreadStrategy> = { up: 'BuyCallSpread', down: 'BuyPutSpread' };

export interface SpreadQuote {
  symbol: UnderlyingSymbol;
  direction: Direction;
  strategy: SpreadStrategy;
  expiry: number;
  spot: number;
  /** The leg bought: the lower call, or the higher put. */
  long: OptionLeg;
  /** The leg sold: the higher call, or the lower put. */
  short: OptionLeg;
  /** USD per unit of the underlying, all below. */
  mark: number;
  /** What the keeper is expected to fill at. */
  price: number;
  fee: number;
  /** Price plus fee: the most one unit can lose. */
  cost: number;
  /** The gap between the strikes: the most one unit can pay at expiry. */
  payout: number;
  /** Where the spread starts to make money at expiry. */
  breakeven: number;
}

export function legsOf(asset: OptionsAsset, expiry: number, direction: Direction): OptionLeg[] {
  const e = asset.expiries.find((x) => x.expiry === expiry);
  return e ? (direction === 'up' ? e.calls : e.puts) : [];
}

/**
 * Prices one bought spread from the feed, the way CallPut's own agent does: the
 * worse of the two legs' risk premiums on the spread's mark, plus the open fee
 * (0.03% of notional, at most 12.5% of the premium). Null when the legs do not
 * make a spread CallPut fills.
 */
export function quoteSpread(asset: OptionsAsset, expiry: number, direction: Direction, long: OptionLeg, short: OptionLeg): SpreadQuote | null {
  const up = direction === 'up';
  if (up ? long.strike >= short.strike : long.strike <= short.strike) return null;
  const mark = long.mark - short.mark;
  if (mark < (MIN_SPREAD_VALUE[asset.symbol] ?? DEFAULT_MIN_SPREAD_VALUE)) return null;
  const payout = Math.abs(short.strike - long.strike);
  const price = mark * (1 + Math.max(long.rpBuy, short.rpSell));
  const fee = Math.min(asset.spot * OPEN_FEE_RATE, price * FEE_CAP_OF_PREMIUM);
  const cost = price + fee;
  // A spread that costs its whole payout can only lose.
  if (cost >= payout) return null;
  return {
    symbol: asset.symbol,
    direction,
    strategy: STRATEGY_OF[direction],
    expiry,
    spot: asset.spot,
    long,
    short,
    mark,
    price,
    fee,
    cost,
    payout,
    breakeven: up ? long.strike + cost : long.strike - cost,
  };
}

/**
 * The spreads worth showing for one view: each pairs a strike with the next one
 * or two further out. Nearest the spot price first: those are the ones a
 * first-time trader means, and a list sorted by strike opens on spreads already
 * deep in the money.
 */
export function candidateSpreads(asset: OptionsAsset, expiry: number, direction: Direction, limit = 6): SpreadQuote[] {
  const legs = legsOf(asset, expiry, direction);
  const ordered = direction === 'up' ? legs : [...legs].reverse();
  const out: SpreadQuote[] = [];
  for (let i = 0; i < ordered.length; i++) {
    for (const step of [1, 2]) {
      const short = ordered[i + step];
      if (!short) continue;
      const q = quoteSpread(asset, expiry, direction, ordered[i]!, short);
      if (q) out.push(q);
    }
  }
  return out.sort((a, b) => Math.abs(a.long.strike - asset.spot) - Math.abs(b.long.strike - asset.spot) || a.payout - b.payout).slice(0, limit);
}

/** A spread on the board by its two leg ids, priced now; null when either leg is gone. */
export function findSpread(board: OptionsBoard, symbol: UnderlyingSymbol, direction: Direction, longId: string, shortId: string): SpreadQuote | null {
  const asset = board.assets.find((a) => a.symbol === symbol);
  if (!asset) return null;
  for (const e of asset.expiries) {
    const legs = direction === 'up' ? e.calls : e.puts;
    const long = legs.find((l) => l.id === longId.toLowerCase());
    const short = legs.find((l) => l.id === shortId.toLowerCase());
    if (long && short) return quoteSpread(asset, e.expiry, direction, long, short);
  }
  return null;
}

export interface SpreadOrder {
  /** Units of the underlying, raw. */
  sizeRaw: bigint;
  size: number;
  /** The most USDC the open takes, raw; the keeper fills a smaller size if the price moved up. */
  amountInRaw: bigint;
  /** What the order risks and can pay at most, in USDC. */
  maxLoss: number;
  maxPayout: number;
}

/** Significant digits a size keeps: enough for any budget, few enough to read. */
const SIZE_DIGITS = 4;

function roundDown(value: number, decimals: number): string {
  if (value <= 0) return '0';
  const magnitude = Math.floor(Math.log10(value));
  const dp = Math.min(decimals, Math.max(0, SIZE_DIGITS - 1 - magnitude));
  const f = 10 ** dp;
  return (Math.floor(value * f) / f).toFixed(dp);
}

/**
 * Sizes an order to a USDC budget: as many units as the budget buys at the
 * quoted cost, rounded down. Null when the budget buys too little to send.
 */
export function orderForBudget(quote: SpreadQuote, budgetUsdc: number): SpreadOrder | null {
  if (!Number.isFinite(budgetUsdc) || budgetUsdc <= 0) return null;
  const { decimals } = CALLPUT_UNDERLYINGS[quote.symbol];
  const size = roundDown(budgetUsdc / quote.cost, decimals);
  return orderForSize(quote, Number(size));
}

/** An order for an exact size in units of the underlying. */
export function orderForSize(quote: SpreadQuote, size: number): SpreadOrder | null {
  if (!Number.isFinite(size) || size <= 0) return null;
  const { decimals } = CALLPUT_UNDERLYINGS[quote.symbol];
  const sizeRaw = parseUnits(size.toFixed(decimals), decimals);
  const amountIn = quote.cost * size;
  const amountInRaw = parseUnits(amountIn.toFixed(CALLPUT_USDC_DECIMALS), CALLPUT_USDC_DECIMALS);
  if (sizeRaw <= 0n || amountInRaw <= 0n) return null;
  return { sizeRaw, size, amountInRaw, maxLoss: amountIn, maxPayout: quote.payout * size };
}

/** What a held bought spread would fetch if sold now, per unit, in USD; null when a leg is off the board. */
export function spreadBid(asset: OptionsAsset, expiry: number, type: 'call' | 'put', longStrike: number, shortStrike: number): number | null {
  const e = asset.expiries.find((x) => x.expiry === expiry);
  const legs = e ? (type === 'call' ? e.calls : e.puts) : [];
  const long = legs.find((l) => l.strike === longStrike);
  const short = legs.find((l) => l.strike === shortStrike);
  if (!long || !short) return null;
  const mark = long.mark - short.mark;
  return Math.max(0, mark * (1 - Math.max(long.rpSell, short.rpBuy)));
}

/** What a bought spread pays per unit at a settlement price. */
export function spreadPayoff(type: 'call' | 'put', longStrike: number, shortStrike: number, price: number): number {
  const width = Math.abs(shortStrike - longStrike);
  const inside = type === 'call' ? price - longStrike : longStrike - price;
  return Math.min(width, Math.max(0, inside));
}
