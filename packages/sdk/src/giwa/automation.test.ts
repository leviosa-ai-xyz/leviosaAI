import { hashTypedData, parseEther, type Address } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';
import {
  PREMIUM_PAYMENT_TOKEN,
  encodeExecuteSession,
  planPremiumPayment,
  planSessionGrant,
  planSessionRevoke,
  sessionBatchTypedData,
} from './automation.js';

const account: Address = '0x00000000000000000000000000000000000000aa';
const router: Address = '0x00000000000000000000000000000000000000bb';
const key: Address = '0x00000000000000000000000000000000000000cc';
const context = { account, nonce: 3n, deadline: 2_000_000_000n };
const krw = (won: bigint) => won * 10n ** 18n;

describe('session plans', () => {
  it('grants with one signature under the step-up threshold', () => {
    const plan = planSessionGrant({
      ...context,
      stepUpKrw: krw(300_000n),
      grant: { key, expiresAt: 1_900_000_000n, maxPerTxKrw: krw(100_000n), maxDailyKrw: krw(299_999n) },
    });
    expect(plan.action).toBe('session_grant');
    expect(plan.requires2fa).toBe(false);
    expect(plan.steps[0]!.to).toBe(account);
    expect(plan.maxOutflowKrw).toBe(0n);
  });

  it('takes a second factor at the threshold', () => {
    const plan = planSessionGrant({
      ...context,
      stepUpKrw: krw(300_000n),
      grant: { key, expiresAt: 1_900_000_000n, maxPerTxKrw: krw(100_000n), maxDailyKrw: krw(300_000n) },
    });
    expect(plan.requires2fa).toBe(true);
  });

  it('never needs a second factor to revoke', () => {
    const plan = planSessionRevoke(context);
    expect(plan.requires2fa).toBe(false);
    expect(plan.steps).toHaveLength(1);
  });
});

describe('premium payment', () => {
  it('pays through the router and declares the outflow', () => {
    const plan = planPremiumPayment({
      ...context,
      router,
      wei: parseEther('0.01'),
      krwPerEth: krw(5_000_000n),
      stepUpKrw: krw(300_000n),
    });
    expect(plan.steps[0]!.to).toBe(router);
    expect(plan.steps[0]!.value).toBe(parseEther('0.01'));
    expect(plan.steps[0]!.data).toContain(PREMIUM_PAYMENT_TOKEN.slice(2).padStart(64, '0'));
    expect(plan.maxOutflowKrw).toBe(krw(50_000n));
    expect(plan.requires2fa).toBe(false);
  });
});

describe('session signatures', () => {
  const signer = privateKeyToAccount(generatePrivateKey());
  const calls = [{ to: router, value: 1n, data: '0x1234' as const }];

  it('binds the signature to the account', () => {
    const one = hashTypedData(sessionBatchTypedData({ account, key: signer.address, calls, nonce: 0n, deadline: 9n }));
    const other = hashTypedData(sessionBatchTypedData({ account: router, key: signer.address, calls, nonce: 0n, deadline: 9n }));
    expect(one).not.toBe(other);
  });

  it('encodes what a relayer sends', async () => {
    const signature = await signer.signTypedData(sessionBatchTypedData({ account, key: signer.address, calls, nonce: 0n, deadline: 9n }));
    const data = encodeExecuteSession({ calls, nonce: 0n, deadline: 9n, signature });
    expect(data.startsWith('0x')).toBe(true);
    expect(data).toContain(signature.slice(2));
  });
});
