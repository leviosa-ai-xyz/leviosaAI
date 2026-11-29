import { canonicalIntent } from './intents.js';
import { messages, type Locale } from './messages.js';
import type { Action } from './types.js';

/**
 * Partner-side limits, applied in the client before anything is shown for
 * signature. The backend enforces its own guards regardless; this is the layer
 * a wallet uses to be stricter than the defaults for its own users.
 */
export interface ClientPolicy {
  /** Highest perp leverage this wallet allows (coin and stock perps). */
  maxLeverage?: number;
  /**
   * Largest USD value one action may move out of the wallet:
   * - transfers, bridges, deposits, swaps — the amount, valued at the latest
   *   prices for non-stable assets;
   * - opening a perp — the margin committed (notional ÷ leverage);
   * - withdrawals and collateral moves — the USDC amount.
   *
   * Closing a position and cancelling orders only reduce risk and are never
   * capped. Amounts that can't be proven — "전액", "절반", percentages, or an
   * asset without a known price — are refused while this is set.
   */
  maxAmountUsd?: number;
  /** Only these intents may execute, e.g. `[INTENTS.transfer, INTENTS.bridge]`. Aliases are folded first. */
  allowIntents?: string[];
  /** These intents never execute. Checked after `allowIntents`. */
  blockIntents?: string[];
}

export type PolicyReason = 'LEVERAGE_CAP' | 'AMOUNT_CAP' | 'AMOUNT_UNKNOWN' | 'INTENT_NOT_ALLOWED';

export type PolicyVerdict = { ok: true } | { ok: false; reason: PolicyReason; message: string };

/** USD prices by lower-case symbol, e.g. `{ eth: 3200, btc: 97000 }`. */
export type UsdPrices = Record<string, number>;

export interface PolicyContext {
  prices?: UsdPrices;
  locale?: Locale;
}

const STABLES = new Set(['usdc', 'usdt', 'usdce', 'usdc.e', 'usdt0', 'dai']);

/** Wrapped and bridged forms are priced as the asset they track. */
const PRICE_ALIAS: Record<string, string> = { cbbtc: 'btc', wbtc: 'btc', weth: 'eth' };

export function intentName(a: Action): string {
  switch (a.kind) {
    case 'supertx':
      return canonicalIntent(a.intent.intent);
    case 'perp-order':
      return a.order.isClose ? 'hypercore_close' : 'hypercore_order';
    case 'perp-withdraw':
      return 'hypercore_withdraw';
    case 'xyz-order':
      return a.order.isClose ? 'xyz_close' : 'xyz_order';
    case 'xyz-cancel':
      return 'xyz_cancel';
    case 'xyz-send-asset':
      return 'xyz_send_asset';
    case 'bridge2-deposit':
    case 'hypercore-deposit':
      return 'hypercore_deposit';
    case 'fusion-deposit':
      return 'fusion_deposit';
    case 'merkl-claim':
      return 'merkl_claim';
  }
}

/** Opening a leveraged position — the only thing `maxLeverage` applies to. */
function openLeverage(a: Action): number | null {
  if ((a.kind === 'perp-order' || a.kind === 'xyz-order') && !a.order.isClose) return a.order.leverage;
  return null;
}

const num = (s: string | number | undefined | null): number | null => {
  if (s === undefined || s === null) return null;
  const raw = String(s).replace(/,/g, '').trim();
  return /^\d+(\.\d+)?$/.test(raw) ? Number(raw) : null;
};

/** The signed Hyperliquid order's limit price — what the notional is actually bound to. */
function perpLimitPrice(action: unknown): number | null {
  const first = (action as { orders?: { p?: string }[] } | null)?.orders?.[0];
  return num(first?.p);
}

function valued(amount: string | undefined, asset: string | undefined, prices: UsdPrices): number | null {
  const n = num(amount);
  if (n === null) return null;
  const sym = (asset ?? '').toLowerCase();
  if (STABLES.has(sym)) return n;
  const price = prices[PRICE_ALIAS[sym] ?? sym];
  return price ? n * price : null;
}

/**
 * The USD value an action moves out, or:
 * - `0` when it moves nothing that the cap is about (closing, cancelling, claiming);
 * - `null` when the value can't be proven.
 */
export function outflowUsd(a: Action, prices: UsdPrices = {}): number | null {
  switch (a.kind) {
    case 'supertx':
      return valued(a.intent.amount, a.intent.asset, prices);
    case 'hypercore-deposit':
      return valued(a.deposit.amount, a.deposit.asset ?? 'usdc', prices);
    case 'perp-order': {
      if (a.order.isClose) return 0;
      const size = num(a.order.size);
      const px = perpLimitPrice(a.order.action);
      return size !== null && px !== null && a.order.leverage > 0 ? (size * px) / a.order.leverage : null;
    }
    case 'xyz-order': {
      if (a.order.isClose) return 0;
      const size = num(a.order.size);
      const px = num(a.order.entryTrigger?.triggerPx ?? a.order.price);
      return size !== null && px !== null && a.order.leverage > 0 ? (size * px) / a.order.leverage : null;
    }
    case 'perp-withdraw':
      return num(a.withdraw.amount);
    case 'xyz-send-asset':
      return num(a.transfer.amount);
    case 'bridge2-deposit':
      return num(a.deposit.amount);
    case 'fusion-deposit': {
      const raw = num(a.deposit.quoteParams.inputAmount);
      return raw === null ? null : raw / 1e6;
    }
    case 'xyz-cancel':
    case 'merkl-claim':
      return 0;
  }
}

export function checkPolicy(action: Action, policy: ClientPolicy | undefined, ctx: PolicyContext = {}): PolicyVerdict {
  if (!policy) return { ok: true };
  const m = messages(ctx.locale).policy;
  const name = intentName(action);

  if (policy.allowIntents && !policy.allowIntents.map(canonicalIntent).includes(name)) {
    return { ok: false, reason: 'INTENT_NOT_ALLOWED', message: m.notAllowed(name) };
  }
  if (policy.blockIntents?.map(canonicalIntent).includes(name)) {
    return { ok: false, reason: 'INTENT_NOT_ALLOWED', message: m.blocked(name) };
  }
  const leverage = openLeverage(action);
  if (policy.maxLeverage !== undefined && leverage !== null && leverage > policy.maxLeverage) {
    return { ok: false, reason: 'LEVERAGE_CAP', message: m.leverage(leverage, policy.maxLeverage) };
  }
  if (policy.maxAmountUsd !== undefined) {
    const usd = outflowUsd(action, ctx.prices);
    if (usd === null) return { ok: false, reason: 'AMOUNT_UNKNOWN', message: m.unknown(policy.maxAmountUsd) };
    if (usd > policy.maxAmountUsd) return { ok: false, reason: 'AMOUNT_CAP', message: m.cap(usd, policy.maxAmountUsd) };
  }
  return { ok: true };
}

/** Whether checking this action needs prices the caller may not have yet. */
export function needsPrices(action: Action, policy: ClientPolicy | undefined): boolean {
  if (policy?.maxAmountUsd === undefined) return false;
  const asset = action.kind === 'supertx' ? action.intent.asset : action.kind === 'hypercore-deposit' ? action.deposit.asset : undefined;
  const sym = (asset ?? '').toLowerCase();
  return !!sym && !STABLES.has(sym);
}
