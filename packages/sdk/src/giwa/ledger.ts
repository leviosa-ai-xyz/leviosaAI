import type { Address, Hex } from 'viem';
import type { PolicyReason } from './policy.js';

export type LedgerKind = 'transfer' | 'swap' | 'receive';

/**
 * One executed (or refused) action, valued in KRW at the moment it ran.
 *
 * Blocked attempts are recorded alongside successful ones on purpose: a ledger
 * that only shows what went through cannot answer "why did nothing happen when
 * I asked?", which is the question a compliance record is for.
 */
export interface LedgerRow {
  /** ISO-8601 UTC. */
  at: string;
  txHash?: Hex;
  kind: LedgerKind;
  /** Symbol as shown to the user: KRW, ETH, WETH. */
  asset: string;
  /**
   * Raw base units of `asset`. Every asset in this deployment (KRW, ETH, WETH)
   * is 18-decimal, which is what lets {@link toCsv} render it with the same
   * formatter as the KRW columns.
   */
  amount: bigint;
  /** Oracle valuation at execution time, KRW 18dp. This is the tax-relevant figure. */
  krwValue: bigint;
  /** Gas cost, converted to KRW 18dp. */
  feeKrw: bigint;
  counterparty?: Address;
  /** Display name, when the counterparty was a known contact. */
  counterpartyLabel?: string;
  policy: 'allowed' | 'blocked';
  blockedReason?: PolicyReason;
  note?: string;
}

export interface LedgerSummary {
  totalOutKrw: bigint;
  totalInKrw: bigint;
  totalFeeKrw: bigint;
  rowCount: number;
  blockedCount: number;
}

export function summarise(rows: readonly LedgerRow[]): LedgerSummary {
  let totalOutKrw = 0n;
  let totalInKrw = 0n;
  let totalFeeKrw = 0n;
  let blockedCount = 0;

  for (const row of rows) {
    if (row.policy === 'blocked') {
      // A blocked attempt moved nothing, so it contributes to neither total.
      blockedCount += 1;
      continue;
    }
    if (row.kind === 'receive') totalInKrw += row.krwValue;
    else totalOutKrw += row.krwValue;
    totalFeeKrw += row.feeKrw;
  }

  return { totalOutKrw, totalInKrw, totalFeeKrw, rowCount: rows.length, blockedCount };
}

const CSV_COLUMNS = [
  'at',
  'txHash',
  'kind',
  'asset',
  'amount',
  'krwValue',
  'feeKrw',
  'counterparty',
  'counterpartyLabel',
  'policy',
  'blockedReason',
  'note',
] as const;

const WAD = 10n ** 18n;

/**
 * Renders rows as CSV for hand-off to an accountant or tax software.
 *
 * This is a record, not a filing. Amounts are written as plain decimal won
 * rather than 18dp base units, because the consumer is a spreadsheet.
 */
export function toCsv(rows: readonly LedgerRow[]): string {
  const lines = [CSV_COLUMNS.join(',')];

  for (const row of rows) {
    const values: string[] = CSV_COLUMNS.map((column) => {
      switch (column) {
        case 'krwValue':
          return formatWon(row.krwValue);
        case 'feeKrw':
          return formatWon(row.feeKrw);
        case 'amount':
          // Decimal, not base units: a row reading `5600000000000000000000`
          // next to a `krwValue` of `5600` reads as two different amounts.
          return formatWon(row.amount);
        default: {
          const value = row[column];
          return value === undefined ? '' : String(value);
        }
      }
    });
    lines.push(values.map(escapeCsv).join(','));
  }

  // Trailing newline: without it, `cat`-ing two exports together silently
  // merges the last row of one into the header of the next.
  return `${lines.join('\n')}\n`;
}

/** 18dp base units to a plain decimal string, trailing zeros trimmed. */
function formatWon(amount: bigint): string {
  const whole = amount / WAD;
  const frac = amount % WAD;
  if (frac === 0n) return whole.toString();
  const trimmed = frac.toString().padStart(18, '0').replace(/0+$/, '');
  return `${whole}.${trimmed}`;
}

function escapeCsv(value: string): string {
  if (!/[",\n]/.test(value)) return value;
  return `"${value.replace(/"/g, '""')}"`;
}
