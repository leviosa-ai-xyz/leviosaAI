import { describe, expect, it } from 'vitest';
import { getAddress } from 'viem';
import { summarise, toCsv, type LedgerRow } from './ledger.js';

const WAD = 10n ** 18n;
const YOUNGHEE = getAddress('0x2222222222222222222222222222222222222222');

const rows: LedgerRow[] = [
  {
    at: '2026-07-19T13:38:03.000Z',
    txHash: '0x516d000000000000000000000000000000000000000000000000000000000465',
    kind: 'receive',
    asset: 'KRW',
    amount: 10_000n * WAD,
    krwValue: 10_000n * WAD,
    feeKrw: 0n,
    counterpartyLabel: '민수',
    policy: 'allowed',
  },
  {
    at: '2026-07-19T13:39:08.000Z',
    txHash: '0xc642000000000000000000000000000000000000000000000000000000000c019',
    kind: 'transfer',
    asset: 'KRW',
    amount: 5_600n * WAD,
    krwValue: 5_600n * WAD,
    feeKrw: 12n * WAD,
    counterparty: YOUNGHEE,
    counterpartyLabel: '영희',
    policy: 'allowed',
    note: '커피값',
  },
  {
    at: '2026-07-19T13:39:19.000Z',
    kind: 'transfer',
    asset: 'KRW',
    amount: 5_000_000n * WAD,
    krwValue: 5_000_000n * WAD,
    feeKrw: 0n,
    counterpartyLabel: '부동산',
    policy: 'blocked',
    blockedReason: 'LIMIT_EXCEEDED',
  },
];

describe('summarise', () => {
  it('separates inflow from outflow', () => {
    const s = summarise(rows);
    expect(s.totalInKrw).toBe(10_000n * WAD);
    expect(s.totalOutKrw).toBe(5_600n * WAD);
    expect(s.totalFeeKrw).toBe(12n * WAD);
  });

  it('counts a blocked attempt without letting it move money', () => {
    const s = summarise(rows);
    expect(s.rowCount).toBe(3);
    expect(s.blockedCount).toBe(1);
    // The 5,000,000원 that was refused appears in neither total.
    expect(s.totalOutKrw).toBe(5_600n * WAD);
  });

  it('handles an empty ledger', () => {
    expect(summarise([])).toEqual({
      totalOutKrw: 0n,
      totalInKrw: 0n,
      totalFeeKrw: 0n,
      rowCount: 0,
      blockedCount: 0,
    });
  });
});

describe('toCsv', () => {
  it('writes a header and one line per row', () => {
    const lines = toCsv(rows).trimEnd().split('\n');
    expect(lines).toHaveLength(4);
    expect(lines[0]).toBe(
      'at,txHash,kind,asset,amount,krwValue,feeKrw,counterparty,counterpartyLabel,policy,blockedReason,note',
    );
  });

  it('renders amounts as plain decimals, not 18dp base units', () => {
    const line = toCsv([rows[1]!]).split('\n')[1]!;
    // Both the asset amount and its KRW valuation read as 5600.
    expect(line).toContain(',KRW,5600,5600,12,');
    expect(line).not.toContain('5600000000000000000000');
  });

  it('renders a sub-won ETH amount without collapsing it to zero', () => {
    const row: LedgerRow = { ...rows[1]!, asset: 'ETH', amount: 19_743_160_687_941_225n };
    expect(toCsv([row]).split('\n')[1]).toContain(',ETH,0.019743160687941225,');
  });

  it('keeps a fractional won value instead of truncating it', () => {
    const row: LedgerRow = { ...rows[1]!, feeKrw: 1_234_500_000_000_000_000n };
    expect(toCsv([row]).split('\n')[1]).toContain(',1.2345,');
  });

  it('leaves a missing optional field empty rather than writing undefined', () => {
    const line = toCsv([rows[2]!]).split('\n')[1]!;
    const cells = line.split(',');
    expect(cells[1]).toBe(''); // no txHash — the transfer never went on-chain
    expect(line).not.toContain('undefined');
  });

  it('records why a blocked row was blocked', () => {
    expect(toCsv([rows[2]!])).toContain('blocked,LIMIT_EXCEEDED');
  });

  it('escapes a note containing a comma', () => {
    const row: LedgerRow = { ...rows[1]!, note: '커피값, 그리고 케이크' };
    expect(toCsv([row])).toContain('"커피값, 그리고 케이크"');
  });

  it('escapes embedded quotes by doubling them', () => {
    const row: LedgerRow = { ...rows[1]!, note: 'said "thanks"' };
    expect(toCsv([row])).toContain('"said ""thanks"""');
  });

  it('ends with a newline so exports can be concatenated', () => {
    expect(toCsv(rows).endsWith('\n')).toBe(true);
  });

  it('emits a header-only file for an empty ledger', () => {
    expect(toCsv([]).trimEnd().split('\n')).toHaveLength(1);
  });
});
