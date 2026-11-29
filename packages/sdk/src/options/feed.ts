import { CALLPUT_UNDERLYINGS, UNDERLYING_SYMBOLS, type UnderlyingSymbol } from './giwa.js';
import { idWord, parseLegId } from './ids.js';

/** One strike of one expiry, as CallPut's feed prices it. */
export interface OptionLeg {
  /** The leg's id as a 32-byte word. */
  id: `0x${string}`;
  strike: number;
  /** USD per unit of the underlying. */
  mark: number;
  /** The keeper fills a buy at mark × (1 + rpBuy) and a sale at mark × (1 − rpSell). */
  rpBuy: number;
  rpSell: number;
  /** Annualized, in percent; null when the feed gives none. */
  iv: number | null;
  delta: number | null;
}

export interface OptionExpiry {
  /** Unix seconds. */
  expiry: number;
  /** By strike, low to high. */
  calls: OptionLeg[];
  puts: OptionLeg[];
}

export interface OptionsAsset {
  symbol: UnderlyingSymbol;
  spot: number;
  expiries: OptionExpiry[];
}

export interface OptionsBoard {
  /** When CallPut last wrote the feed, in ms. */
  updatedAt: number;
  assets: OptionsAsset[];
}

export class OptionsFeedError extends Error {
  constructor(
    message: string,
    readonly code: 'MALFORMED' | 'STALE' | 'MISMATCH',
  ) {
    super(message);
    this.name = 'OptionsFeedError';
  }
}

/** Older than this, the feed's prices are not offered. */
export const FEED_MAX_AGE_MS = 5 * 60_000;

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);

function num(v: unknown, path: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new OptionsFeedError(`${path} must be a finite number`, 'MALFORMED');
  return v;
}

const optional = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/**
 * Reads CallPut's market feed into a board of tradable legs. Unavailable legs,
 * past expiries and underlyings not on GIWA are left out. A leg whose id does
 * not encode its own asset, expiry and strike throws: an order built from it
 * would buy something else than the page shows.
 */
export function parseCallPutFeed(payload: unknown, nowMs = Date.now(), maxAgeMs = FEED_MAX_AGE_MS): OptionsBoard {
  if (!isRec(payload) || !isRec(payload.data)) throw new OptionsFeedError('feed must be an object with data', 'MALFORMED');
  const updatedAt =
    typeof payload.timestamp === 'number' ? payload.timestamp : typeof payload.lastUpdatedAt === 'string' ? Date.parse(payload.lastUpdatedAt) : NaN;
  if (!Number.isFinite(updatedAt)) throw new OptionsFeedError('feed has no timestamp', 'MALFORMED');
  if (nowMs - updatedAt > maxAgeMs) throw new OptionsFeedError(`feed is ${Math.round((nowMs - updatedAt) / 1000)}s old`, 'STALE');

  const market = payload.data.market;
  const spots = payload.data.spotIndices;
  if (!isRec(market) || !isRec(spots)) throw new OptionsFeedError('feed lacks market or spotIndices', 'MALFORMED');
  const nowSec = Math.floor(nowMs / 1000);

  const assets: OptionsAsset[] = [];
  for (const symbol of UNDERLYING_SYMBOLS) {
    const entry = market[symbol];
    if (!isRec(entry) || !isRec(entry.options)) continue;
    const spot = optional(spots[symbol]);
    if (spot === null || spot <= 0) continue;
    const { index } = CALLPUT_UNDERLYINGS[symbol];

    const expiries: OptionExpiry[] = [];
    for (const [key, byType] of Object.entries(entry.options)) {
      const expiry = Number(key);
      if (!Number.isSafeInteger(expiry) || expiry <= nowSec || !isRec(byType)) continue;
      const legs = (side: 'call' | 'put'): OptionLeg[] => {
        const rows = byType[side];
        if (!Array.isArray(rows)) return [];
        const out: OptionLeg[] = [];
        rows.forEach((row: unknown, i) => {
          const path = `${symbol}.${key}.${side}[${i}]`;
          if (!isRec(row) || row.isOptionAvailable !== true) return;
          const mark = num(row.markPrice, `${path}.markPrice`);
          const rpBuy = num(row.riskPremiumRateForBuy, `${path}.riskPremiumRateForBuy`);
          const rpSell = num(row.riskPremiumRateForSell, `${path}.riskPremiumRateForSell`);
          const strike = num(row.strikePrice, `${path}.strikePrice`);
          if (mark < 0 || rpBuy < 0 || rpSell < 0 || strike <= 0) return;
          if (typeof row.optionId !== 'string' || !/^(0x[0-9a-fA-F]{1,64}|[1-9]\d*)$/.test(row.optionId)) {
            throw new OptionsFeedError(`${path}.optionId is not an id`, 'MALFORMED');
          }
          const id = BigInt(row.optionId);
          const decoded = parseLegId(id);
          if (decoded.index !== index || decoded.expiry !== expiry || decoded.strike !== strike) {
            throw new OptionsFeedError(`${path}.optionId encodes ${decoded.index}/${decoded.expiry}/${decoded.strike}`, 'MISMATCH');
          }
          const iv = optional(row.markIv);
          out.push({ id: idWord(id), strike, mark, rpBuy, rpSell, iv: iv === null ? null : Math.round(iv * 10_000) / 100, delta: optional(row.delta) });
        });
        return out.sort((a, b) => a.strike - b.strike);
      };
      const calls = legs('call');
      const puts = legs('put');
      if (calls.length || puts.length) expiries.push({ expiry, calls, puts });
    }
    if (expiries.length) assets.push({ symbol, spot, expiries: expiries.sort((a, b) => a.expiry - b.expiry) });
  }
  return { updatedAt, assets };
}
