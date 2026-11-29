import { underlyingByIndex, type UnderlyingSymbol } from './giwa.js';

export type OptionType = 'call' | 'put';

/** What one option leg's id encodes: asset index, expiry and strike. */
export interface LegId {
  index: number;
  expiry: number;
  strike: number;
}

export function parseLegId(id: bigint): LegId {
  return {
    index: Number((id >> 240n) & 0xffffn),
    expiry: Number((id >> 200n) & 0xff_ffff_ffffn),
    strike: Number((id >> 152n) & 0xffff_ffff_ffffn),
  };
}

/** What a position token id encodes: a spread held long or short, its type and both strikes. */
export interface PositionId {
  symbol: UnderlyingSymbol | null;
  index: number;
  expiry: number;
  isLong: boolean;
  type: OptionType;
  /** The leg the spread is named for: the bought leg of a long spread. */
  strike: number;
  /** The other leg; 0 for a single option. */
  pairStrike: number;
}

/** CallPut marks a long position with this flag byte. */
const LONG_FLAG = 0x56;

export function decodePositionId(id: bigint): PositionId {
  const hex = id.toString(16).padStart(64, '0');
  const index = Number.parseInt(hex.slice(0, 4), 16);
  const naked = Number.parseInt(hex.slice(16, 28), 16);
  const pair = Number.parseInt(hex.slice(28, 40), 16);
  return {
    symbol: underlyingByIndex(index),
    index,
    expiry: Number.parseInt(hex.slice(4, 14), 16),
    isLong: Number.parseInt(hex.slice(14, 16), 16) === LONG_FLAG,
    type: (naked % 8 & 4) !== 0 ? 'call' : 'put',
    strike: Math.floor(naked / 8),
    pairStrike: pair > 0 ? Math.floor(pair / 8) : 0,
  };
}

/** A token id as the 32-byte word the contracts take. */
export function idWord(id: bigint): `0x${string}` {
  return `0x${id.toString(16).padStart(64, '0')}`;
}
