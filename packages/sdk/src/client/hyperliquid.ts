import { keccak256, type Hex } from 'viem';
import { LeviosaError } from './errors.js';
import { messages, type Messages } from './messages.js';
import type { TypedDataPayload, XyzOrderData } from './types.js';

/**
 * Direct Hyperliquid access for the HIP-3 `xyz` dex (stock, index, commodity
 * and FX perps). The Leviosa API builds coin-perp actions for us; for xyz it
 * returns only the order parameters, so the action is built, hashed and
 * submitted here — the same wire format Hyperliquid's own clients use.
 */

export const HYPERLIQUID_API = 'https://api.hyperliquid.xyz';
const XYZ_DEX = 'xyz';

export interface XyzMarket {
  /** "xyz:TSLA" */
  coin: string;
  /** "TSLA" */
  shortName: string;
  /** 100_000 + perpDexIndex × 10_000 + indexInMeta — computed at runtime, never hard-coded. */
  asset: number;
  szDecimals: number;
  maxLeverage: number;
  isDelisted: boolean;
  markPx: string;
}

export interface HlOrderResult {
  status: 'filled' | 'resting' | 'submitted';
  oid?: number;
  filledSz?: string;
  avgPx?: string;
}

export interface HlCancelResult {
  cancelled: number[];
  failed: { oid: number; error: string }[];
}

type Fetch = typeof fetch;

/* ---------------------------------------------------------------------------
 * msgpack — only what Hyperliquid actions contain: maps (insertion order is
 * significant for the hash), arrays, strings, booleans, integers, null.
 * ------------------------------------------------------------------------- */

export function msgpackEncode(value: unknown): Uint8Array {
  const out: number[] = [];
  const u32 = (n: number) => out.push((n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff);

  const write = (v: unknown): void => {
    if (v === null || v === undefined) return void out.push(0xc0);
    if (typeof v === 'boolean') return void out.push(v ? 0xc3 : 0xc2);
    if (typeof v === 'number') return writeNum(v);
    if (typeof v === 'string') return writeStr(v);
    if (Array.isArray(v)) {
      const n = v.length;
      if (n <= 15) out.push(0x90 | n);
      else if (n <= 0xffff) out.push(0xdc, n >> 8, n & 0xff);
      else (out.push(0xdd), u32(n));
      return v.forEach(write);
    }
    if (typeof v === 'object') {
      const entries = Object.entries(v as Record<string, unknown>).filter(([, x]) => x !== undefined);
      const n = entries.length;
      if (n <= 15) out.push(0x80 | n);
      else if (n <= 0xffff) out.push(0xde, n >> 8, n & 0xff);
      else (out.push(0xdf), u32(n));
      for (const [k, x] of entries) (writeStr(k), write(x));
      return;
    }
    throw new LeviosaError('EXECUTION_FAILED', `msgpack: unsupported ${typeof v}`);
  };

  const writeNum = (n: number) => {
    if (!Number.isInteger(n)) {
      const b = new DataView(new ArrayBuffer(8));
      b.setFloat64(0, n);
      return void out.push(0xcb, ...new Uint8Array(b.buffer));
    }
    if (n >= 0) {
      if (n <= 0x7f) out.push(n);
      else if (n <= 0xff) out.push(0xcc, n);
      else if (n <= 0xffff) out.push(0xcd, n >> 8, n & 0xff);
      else if (n <= 0xffffffff) (out.push(0xce), u32(n));
      else {
        const b = new DataView(new ArrayBuffer(8));
        b.setBigUint64(0, BigInt(n));
        out.push(0xcf, ...new Uint8Array(b.buffer));
      }
    } else if (n >= -32) out.push(n & 0xff);
    else if (n >= -128) out.push(0xd0, n & 0xff);
    else if (n >= -32768) out.push(0xd1, (n >> 8) & 0xff, n & 0xff);
    else (out.push(0xd2), u32(n));
  };

  const writeStr = (s: string) => {
    const b = new TextEncoder().encode(s);
    const n = b.length;
    if (n <= 31) out.push(0xa0 | n);
    else if (n <= 0xff) out.push(0xd9, n);
    else if (n <= 0xffff) out.push(0xda, n >> 8, n & 0xff);
    else (out.push(0xdb), u32(n));
    out.push(...b);
  };

  write(value);
  return new Uint8Array(out);
}

/** keccak256(msgpack(action) ‖ nonce as u64 BE ‖ 0x00) — no vault. */
export function actionHash(action: object, nonce: number): Hex {
  const a = msgpackEncode(action);
  const buf = new Uint8Array(a.length + 9);
  buf.set(a, 0);
  new DataView(buf.buffer).setBigUint64(a.length, BigInt(nonce));
  buf[a.length + 8] = 0;
  return keccak256(buf);
}

/** The "phantom agent" typed data every L1 action is signed as. */
export function agentTypedData(connectionId: Hex): TypedDataPayload {
  return {
    domain: { name: 'Exchange', version: '1', chainId: 1337, verifyingContract: '0x0000000000000000000000000000000000000000' },
    types: {
      Agent: [
        { name: 'source', type: 'string' },
        { name: 'connectionId', type: 'bytes32' },
      ],
    },
    primaryType: 'Agent',
    message: { source: 'a', connectionId },
  };
}

/**
 * Order action for an xyz market. Field order matters: Hyperliquid hashes the
 * msgpack bytes, so keys must be exactly a, b, p, s, r, t (then c).
 */
export function buildXyzOrderAction(asset: number, o: XyzOrderData) {
  const entry = !o.isClose && o.entryTrigger ? o.entryTrigger : undefined;
  // TP/SL attach to a plain opening order only — not to a close, not to a trigger entry.
  const tp = !o.isClose && !entry ? o.tp : undefined;
  const sl = !o.isClose && !entry ? o.sl : undefined;
  const orders: Record<string, unknown>[] = [
    {
      a: asset,
      b: o.isBuy,
      p: entry ? entry.triggerPx : o.price,
      s: o.size,
      r: o.reduceOnly ?? false,
      t: entry ? { trigger: { isMarket: true, triggerPx: entry.triggerPx, tpsl: entry.tpsl } } : { limit: { tif: 'Ioc' } },
    },
  ];
  if (tp) orders.push({ a: asset, b: !o.isBuy, p: tp, s: o.size, r: true, t: { trigger: { isMarket: true, triggerPx: tp, tpsl: 'tp' } } });
  if (sl) orders.push({ a: asset, b: !o.isBuy, p: sl, s: o.size, r: true, t: { trigger: { isMarket: true, triggerPx: sl, tpsl: 'sl' } } });
  return { type: 'order', orders, grouping: tp || sl ? 'normalTpsl' : 'na' };
}

const ERROR_HINTS: [RegExp, keyof Messages['hl']][] = [
  [/Insufficient margin/i, 'margin'],
  [/tick size/i, 'tick'],
  [/lot size/i, 'lot'],
  [/Min notional|minimum value/i, 'minNotional'],
  [/reduce only/i, 'reduceOnly'],
  [/halted/i, 'halted'],
  [/does not exist/i, 'noCollateral'],
];

function describe(raw: unknown, m: Messages): string {
  const msg = typeof raw === 'string' ? raw : JSON.stringify(raw);
  const hit = ERROR_HINTS.find(([re]) => re.test(msg));
  return hit ? m.hl[hit[1]] : msg;
}

/** A small Hyperliquid client bound to one fetch and base URL. */
export class Hyperliquid {
  private markets: Promise<Map<string, XyzMarket>> | null = null;

  constructor(
    private readonly fetchImpl: Fetch,
    readonly baseUrl: string = HYPERLIQUID_API,
    private readonly m: () => Messages = () => messages('en'),
    private readonly timeoutMs = 30_000,
  ) {}

  private async post<T>(path: '/info' | '/exchange', body: unknown): Promise<T> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
    } catch (e) {
      if (ctrl.signal.aborted) throw new LeviosaError('REQUEST_TIMEOUT', `Hyperliquid ${path} did not answer in ${this.timeoutMs}ms.`);
      throw new LeviosaError('NETWORK', `Could not reach Hyperliquid: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      clearTimeout(timer);
    }
    if (res.status >= 500) throw new LeviosaError('SERVER_ERROR', `Hyperliquid ${path} → HTTP ${res.status}`, { status: res.status });
    if (!res.ok) throw new LeviosaError('NETWORK', `Hyperliquid ${path} → HTTP ${res.status}: ${await res.text().catch(() => '')}`);
    try {
      return (await res.json()) as T;
    } catch {
      throw new LeviosaError('SERVER_ERROR', `Hyperliquid ${path} returned a non-JSON body.`, { status: res.status });
    }
  }

  /** Every xyz market, keyed by upper-case short name. Cached; `refresh` reloads. */
  xyzMarkets(refresh = false): Promise<Map<string, XyzMarket>> {
    if (!this.markets || refresh) {
      this.markets = this.loadMarkets().catch((e) => {
        this.markets = null;
        throw e;
      });
    }
    return this.markets;
  }

  private async loadMarkets(): Promise<Map<string, XyzMarket>> {
    const dexes = await this.post<(string | { name: string } | null)[]>('/info', { type: 'perpDexs' });
    const dexIndex = dexes.findIndex((d) => (typeof d === 'string' ? d : d?.name) === XYZ_DEX);
    if (dexIndex < 0) throw new LeviosaError('NETWORK', this.m().unknownMarket('xyz'));
    const [meta, ctxs] = await this.post<[{ universe: { name: string; szDecimals: number; maxLeverage: number; isDelisted?: boolean }[] }, { markPx?: string }[]]>(
      '/info',
      { type: 'metaAndAssetCtxs', dex: XYZ_DEX },
    );
    const map = new Map<string, XyzMarket>();
    meta.universe.forEach((u, i) => {
      const shortName = u.name.startsWith(`${XYZ_DEX}:`) ? u.name.slice(XYZ_DEX.length + 1) : u.name;
      map.set(shortName.toUpperCase(), {
        coin: u.name,
        shortName,
        asset: 100_000 + dexIndex * 10_000 + i,
        szDecimals: u.szDecimals,
        maxLeverage: u.maxLeverage,
        isDelisted: u.isDelisted ?? false,
        markPx: ctxs[i]?.markPx ?? '0',
      });
    });
    return map;
  }

  async xyzMarket(shortName: string): Promise<XyzMarket> {
    const m = (await this.xyzMarkets()).get(shortName.toUpperCase());
    if (!m) throw new LeviosaError('EXECUTION_FAILED', this.m().unknownMarket(shortName));
    if (m.isDelisted) throw new LeviosaError('EXECUTION_FAILED', this.m().delisted(shortName));
    return m;
  }

  /** Open order ids on the main dex (`dex` omitted) or on xyz, optionally for one coin. */
  async openOrderIds(user: string, opts: { dex?: 'xyz'; coin?: string } = {}): Promise<number[]> {
    const orders = await this.post<{ coin: string; oid: number }[]>('/info', { type: 'openOrders', user, ...(opts.dex ? { dex: opts.dex } : {}) });
    const want = opts.coin?.toUpperCase();
    return orders.filter((o) => (opts.dex ? o.coin.startsWith(`${XYZ_DEX}:`) : !o.coin.startsWith(`${XYZ_DEX}:`)) && (!want || o.coin.toUpperCase() === want)).map((o) => o.oid);
  }

  /** Submit a signed L1 action. */
  async exchange(action: object, nonce: number, signature: { r: string; s: string; v: number }): Promise<unknown> {
    return this.post('/exchange', { action, nonce, signature });
  }

  static parseOrder(raw: unknown, m: Messages = messages('en')): HlOrderResult {
    const r = raw as { status?: string; response?: { data?: { statuses?: unknown[] } } | string };
    if (r.status !== 'ok') throw new LeviosaError('EXECUTION_FAILED', describe(r.response ?? r, m));
    const first = ((typeof r.response === 'object' ? r.response?.data?.statuses : undefined)?.[0] ?? {}) as Record<string, any>;
    if ('error' in first) throw new LeviosaError('EXECUTION_FAILED', describe(first.error, m));
    if ('filled' in first) return { status: 'filled', oid: first.filled.oid, filledSz: first.filled.totalSz, avgPx: first.filled.avgPx };
    if ('resting' in first) return { status: 'resting', oid: first.resting.oid };
    return { status: 'submitted' };
  }

  static parseCancel(raw: unknown, oids: number[], m: Messages = messages('en')): HlCancelResult {
    const r = raw as { status?: string; response?: { data?: { statuses?: unknown[] } } | string };
    if (r.status !== 'ok') throw new LeviosaError('EXECUTION_FAILED', describe(r.response ?? r, m));
    const statuses = (typeof r.response === 'object' ? r.response?.data?.statuses : undefined) ?? [];
    const out: HlCancelResult = { cancelled: [], failed: [] };
    statuses.forEach((s, i) => {
      const oid = oids[i]!;
      if (s === 'success') out.cancelled.push(oid);
      else out.failed.push({ oid, error: describe((s as { error?: unknown })?.error ?? s, m) });
    });
    return out;
  }
}
