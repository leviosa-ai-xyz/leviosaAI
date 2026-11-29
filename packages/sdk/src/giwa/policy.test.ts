import { describe, expect, it } from 'vitest';
import { getAddress } from 'viem';
import type { ExecutionPlan } from './planner.js';
import { precheckPlan, type PolicyState } from './policy.js';

const YOUNGHEE = getAddress('0x2222222222222222222222222222222222222222');
const SCAMMER = getAddress('0x6666666666666666666666666666666666666666');
const STRANGER = getAddress('0x7777777777777777777777777777777777777777');

const WAD = 10n ** 18n;
const won = (n: bigint) => n * WAD;

function plan(overrides: Partial<ExecutionPlan> = {}): ExecutionPlan {
  return {
    planId: 'test-plan',
    action: 'transfer',
    summary: '테스트 송금',
    steps: [],
    assets: [],
    maxOutflowKrw: won(5_600n),
    requires2fa: false,
    nonce: 0n,
    deadline: 1_800_000_000n,
    recipient: { address: YOUNGHEE, label: '영희' },
    ...overrides,
  };
}

function state(overrides: Partial<PolicyState> = {}): PolicyState {
  return {
    tier: 0,
    limits: { dailyKrw: won(1_000_000n), perTxKrw: won(1_000_000n), stepUpKrw: won(300_000n) },
    remainingDailyKrw: won(1_000_000n),
    verifiedTransferMode: true,
    blacklisted: [SCAMMER],
    verifiedRecipients: [YOUNGHEE],
    ...overrides,
  };
}

describe('precheckPlan', () => {
  it('allows a small transfer to a verified contact', () => {
    expect(precheckPlan(plan(), state())).toEqual({ ok: true, requires2fa: false });
  });

  it('flags 2FA once the amount reaches the step-up threshold', () => {
    const verdict = precheckPlan(plan({ maxOutflowKrw: won(500_000n) }), state());
    expect(verdict).toEqual({ ok: true, requires2fa: true });
  });

  it('reports BLACKLISTED for a blocked counterparty', () => {
    const verdict = precheckPlan(
      plan({ recipient: { address: SCAMMER, label: '익명 투자방' } }),
      // Verified as well, to prove the blacklist wins.
      state({ verifiedRecipients: [YOUNGHEE, SCAMMER] }),
    );
    expect(verdict).toMatchObject({ ok: false, reason: 'BLACKLISTED' });
  });

  it('reports NOT_VERIFIED while Verified Transfer is on', () => {
    const verdict = precheckPlan(plan({ recipient: { address: STRANGER } }), state());
    expect(verdict).toMatchObject({ ok: false, reason: 'NOT_VERIFIED' });
  });

  it('allows an unknown recipient once the user opts out', () => {
    const verdict = precheckPlan(
      plan({ recipient: { address: STRANGER } }),
      state({ verifiedTransferMode: false }),
    );
    expect(verdict.ok).toBe(true);
  });

  it('reports LIMIT_EXCEEDED when the batch is over the per-tx cap', () => {
    const verdict = precheckPlan(plan({ maxOutflowKrw: won(5_000_000n) }), state());
    expect(verdict).toMatchObject({ ok: false, reason: 'LIMIT_EXCEEDED' });
    if (!verdict.ok) expect(verdict.detail).toContain('per-transfer limit');
  });

  it('reports LIMIT_EXCEEDED when the window is nearly spent', () => {
    const verdict = precheckPlan(
      plan({ maxOutflowKrw: won(200_000n) }),
      state({ remainingDailyKrw: won(100_000n) }),
    );
    expect(verdict).toMatchObject({ ok: false, reason: 'LIMIT_EXCEEDED' });
    if (!verdict.ok) expect(verdict.detail).toContain("what is left of today's limit");
  });

  it('reports TIER_TOO_LOW when the tier has no allowance at all', () => {
    const verdict = precheckPlan(
      plan(),
      state({ limits: { dailyKrw: 0n, perTxKrw: 0n, stepUpKrw: 0n } }),
    );
    expect(verdict).toMatchObject({ ok: false, reason: 'TIER_TOO_LOW' });
  });

  it('lets a raised tier through what tier 0 refused', () => {
    const big = plan({ maxOutflowKrw: won(5_000_000n) });
    expect(precheckPlan(big, state()).ok).toBe(false);

    const verified = state({
      tier: 2,
      limits: { dailyKrw: won(50_000_000n), perTxKrw: won(50_000_000n), stepUpKrw: won(1_000_000n) },
      remainingDailyKrw: won(50_000_000n),
    });
    expect(precheckPlan(big, verified)).toEqual({ ok: true, requires2fa: true });
  });

  it('does not treat contract targets as counterparties', () => {
    // A swap has no recipient — only allowlisted contracts — so Verified
    // Transfer must not block it.
    const swap = plan({ action: 'swap', recipient: undefined, maxOutflowKrw: won(100_000n) });
    expect(precheckPlan(swap, state()).ok).toBe(true);
  });
});

describe('precheckPlan — deposit address registration', () => {
  it('does not require the address being registered to be a verified recipient', () => {
    const unknown = getAddress('0x0000000000000000000000000000000000000b17');
    const reg = plan({ action: 'register_deposit_address', maxOutflowKrw: 0n, recipient: { address: unknown } });
    expect(precheckPlan(reg, state()).ok).toBe(true);
  });

  it('still refuses to register a blacklisted address', () => {
    const bad = getAddress('0x0000000000000000000000000000000000000bad');
    const reg = plan({ action: 'register_deposit_address', maxOutflowKrw: 0n, recipient: { address: bad } });
    expect(precheckPlan(reg, state({ blacklisted: [bad] }))).toMatchObject({ ok: false, reason: 'BLACKLISTED' });
  });
});
