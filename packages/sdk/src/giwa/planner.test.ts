import { describe, expect, it } from 'vitest';
import { decodeFunctionData, getAddress, type Address } from 'viem';
import { leviosaDelegateAbi, leviosaSavingsVaultAbi, mockKrwAbi, miniV3ManagerAbi } from './abi.js';
import type { Deployment } from './addresses.js';
import { NATIVE_ASSET } from './addresses.js';
import type { Intent } from './intent.js';
import {
  PlanError,
  planIntent,
  toCalls,
  krwToWei,
  weiToKrw,
  type PlanContext,
  type RecipientResolver,
} from './planner.js';

const ACCOUNT = getAddress('0x1111111111111111111111111111111111111111');
const YOUNGHEE = getAddress('0x2222222222222222222222222222222222222222');

const DEPLOYMENT: Deployment = {
  chainId: 91342,
  krwOracle: getAddress('0x00000000000000000000000000000000000000a1'),
  dojang: getAddress('0x00000000000000000000000000000000000000a2'),
  krw: getAddress('0x00000000000000000000000000000000000000a3'),
  policyRegistry: getAddress('0x00000000000000000000000000000000000000a4'),
  delegate: getAddress('0x00000000000000000000000000000000000000a5'),
  uniswapV3Factory: getAddress('0x00000000000000000000000000000000000000a6'),
  miniV3Manager: getAddress('0x00000000000000000000000000000000000000a7'),
  weth9: getAddress('0x4200000000000000000000000000000000000006'),
  poolFee: 3000,
  krwWethPool: getAddress('0x00000000000000000000000000000000000000a9'),
  mweth: getAddress('0x00000000000000000000000000000000000000aa'),
  mwbtc: getAddress('0x00000000000000000000000000000000000000ab'),
  krwMwethPool: getAddress('0x00000000000000000000000000000000000000ac'),
  krwMwbtcPool: getAddress('0x00000000000000000000000000000000000000ad'),
  savingsVault: getAddress('0x00000000000000000000000000000000000000ae'),
};

/** Knows exactly one contact — everything else must fail to resolve. */
const resolver: RecipientResolver = {
  async resolve(input) {
    if (input === '영희') return { address: YOUNGHEE, label: '영희', verified: true };
    if (input.toLowerCase() === YOUNGHEE.toLowerCase()) {
      return { address: YOUNGHEE, label: '영희', verified: true };
    }
    return null;
  },
};

const KRW_PER_ETH = 5_000_000n * 10n ** 18n;

function ctx(overrides: Partial<PlanContext> = {}): PlanContext {
  return {
    deployment: DEPLOYMENT,
    account: ACCOUNT,
    resolver,
    krwPerEth: KRW_PER_ETH,
    nonce: 0n,
    deadline: 1_800_000_000n,
    ...overrides,
  };
}

const won = (n: bigint) => (n * 10n ** 18n).toString();

describe('planIntent — transfer', () => {
  it('encodes a KRW transfer to a resolved contact', async () => {
    const intent: Intent = { action: 'transfer', asset: 'KRW', amountKrw: won(5_600n), recipient: '영희' };
    const plan = await planIntent(intent, ctx());

    expect(plan.steps).toHaveLength(1);
    expect(plan.assets).toEqual([DEPLOYMENT.krw]);
    expect(plan.maxOutflowKrw).toBe(5_600n * 10n ** 18n);
    expect(plan.recipient?.address).toBe(YOUNGHEE);
    expect(plan.summary).toContain('영희');

    const decoded = decodeFunctionData({ abi: mockKrwAbi, data: plan.steps[0]!.data });
    expect(decoded.functionName).toBe('transfer');
    expect(decoded.args).toEqual([YOUNGHEE, 5_600n * 10n ** 18n]);
  });

  it('sends native ETH with empty calldata so the delegate sees a counterparty', async () => {
    const intent: Intent = { action: 'transfer', asset: 'ETH', amountRaw: (10n ** 17n).toString(), recipient: '영희' };
    const plan = await planIntent(intent, ctx());

    expect(plan.steps[0]!.to).toBe(YOUNGHEE);
    expect(plan.steps[0]!.value).toBe(10n ** 17n);
    expect(plan.steps[0]!.data).toBe('0x');
    expect(plan.assets).toEqual([NATIVE_ASSET]);
    // 0.1 ETH at 5,000,000원/ETH.
    expect(plan.maxOutflowKrw).toBe(500_000n * 10n ** 18n);
  });

  it('converts a won-denominated ETH transfer through the oracle rate', async () => {
    const intent: Intent = { action: 'transfer', asset: 'ETH', amountKrw: won(500_000n), recipient: '영희' };
    const plan = await planIntent(intent, ctx());
    expect(plan.steps[0]!.value).toBe(10n ** 17n);
  });

  it('accepts a literal address and still attaches the resolver label', async () => {
    const intent: Intent = { action: 'transfer', amountKrw: won(1_000n), recipient: YOUNGHEE };
    const plan = await planIntent(intent, ctx());
    expect(plan.recipient?.label).toBe('영희');
  });

  it('keeps an unknown literal address rather than rejecting it', async () => {
    const stranger = getAddress('0x3333333333333333333333333333333333333333');
    const intent: Intent = { action: 'transfer', amountKrw: won(1_000n), recipient: stranger };
    const plan = await planIntent(intent, ctx());
    expect(plan.recipient?.address).toBe(stranger);
    expect(plan.recipient?.label).toBeUndefined();
  });
});

describe('planIntent — refuses to invent things', () => {
  it('throws rather than fabricating an address for an unknown name', async () => {
    const intent: Intent = { action: 'transfer', amountKrw: won(10_000n), recipient: '철수' };

    await expect(planIntent(intent, ctx())).rejects.toThrow(PlanError);
    await expect(planIntent(intent, ctx())).rejects.toMatchObject({ code: 'UNRESOLVED_RECIPIENT' });
  });

  it('throws when the intent has no recipient at all', async () => {
    const intent: Intent = { action: 'transfer', amountKrw: won(10_000n) };
    await expect(planIntent(intent, ctx())).rejects.toMatchObject({ code: 'MISSING_RECIPIENT' });
  });

  it('throws when the intent has no amount', async () => {
    const intent: Intent = { action: 'transfer', recipient: '영희' };
    await expect(planIntent(intent, ctx())).rejects.toMatchObject({ code: 'MISSING_AMOUNT' });
  });

  it('refuses a swap without a live quote, since minOut would be a guess', async () => {
    const intent: Intent = { action: 'swap', asset: 'KRW', targetAsset: 'ETH', amountKrw: won(100_000n) };
    await expect(planIntent(intent, ctx())).rejects.toMatchObject({ code: 'MISSING_QUOTE' });
  });

  it('refuses to plan a read-only action', async () => {
    const intent: Intent = { action: 'check_balance' };
    await expect(planIntent(intent, ctx())).rejects.toMatchObject({ code: 'UNSUPPORTED_ACTION' });
  });
});

describe('planIntent — swap', () => {
  const quote = { amountOut: 19_743_160_687_941_225n };

  it('lists both sides of the pool as observed assets', async () => {
    const intent: Intent = { action: 'swap', asset: 'KRW', targetAsset: 'ETH', amountKrw: won(100_000n) };
    const plan = await planIntent(intent, ctx({ swapQuote: quote }));

    expect(plan.assets).toHaveLength(2);
    expect(plan.assets).toContain(DEPLOYMENT.krw);
    // Buys route through the deep mock pool, not the faucet-capped WETH9 one.
    expect(plan.assets).toContain(DEPLOYMENT.mweth);
  });

  it('approves the router for the exact amount, then swaps', async () => {
    const amount = 100_000n * 10n ** 18n;
    const intent: Intent = { action: 'swap', asset: 'KRW', targetAsset: 'ETH', amountKrw: amount.toString() };
    const plan = await planIntent(intent, ctx({ swapQuote: quote }));

    expect(plan.steps).toHaveLength(2);

    const approve = decodeFunctionData({ abi: mockKrwAbi, data: plan.steps[0]!.data });
    expect(approve.functionName).toBe('approve');
    expect(approve.args).toEqual([DEPLOYMENT.miniV3Manager, amount]);

    const swap = decodeFunctionData({ abi: miniV3ManagerAbi, data: plan.steps[1]!.data });
    expect(swap.functionName).toBe('exactInputSingle');
    expect(swap.args?.[0]).toBe(DEPLOYMENT.krwMwethPool);
    expect(swap.args?.[1]).toBe(DEPLOYMENT.krw);
    expect(swap.args?.[2]).toBe(amount);
    // 1% default slippage off the quote.
    expect(swap.args?.[3]).toBe((quote.amountOut * 9_900n) / 10_000n);
    expect(swap.args?.[4]).toBe(ACCOUNT);
  });

  it('routes a BTC purchase through the mWBTC pool with 8-decimal amounts', async () => {
    // 50,000원 at 1.5억원/BTC ≈ 0.000332 BTC — in mWBTC's 8dp base units.
    const btcQuote = { amountOut: 33_222n }; // 0.00033222 BTC
    const amount = 50_000n * 10n ** 18n;
    const intent: Intent = { action: 'swap', asset: 'KRW', targetAsset: 'BTC', amountKrw: amount.toString() };
    const plan = await planIntent(intent, ctx({ swapQuote: btcQuote }));

    expect(plan.assets).toContain(DEPLOYMENT.mwbtc);
    expect(plan.assets).not.toContain(DEPLOYMENT.mweth);
    expect(plan.maxOutflowKrw).toBe(amount);

    const swap = decodeFunctionData({ abi: miniV3ManagerAbi, data: plan.steps[1]!.data });
    expect(swap.args?.[0]).toBe(DEPLOYMENT.krwMwbtcPool);
    expect(swap.args?.[1]).toBe(DEPLOYMENT.krw);
    // minOut stays in the pool's own 8dp units — no 18dp scaling sneaks in.
    expect(swap.args?.[3]).toBe((btcQuote.amountOut * 9_900n) / 10_000n);
    // The summary formats 8dp units as a BTC decimal, not as wei.
    expect(plan.summary).toContain('BTC');
    expect(plan.summary).toContain('0.000329'); // 32,889 units ÷ 1e8, toFixed(6)
  });

  it('refuses a pair no pool exists for', async () => {
    const intent: Intent = { action: 'swap', asset: 'KRW', targetAsset: 'KRW', amountKrw: won(1_000n) };
    await expect(planIntent(intent, ctx({ swapQuote: quote }))).rejects.toMatchObject({
      code: 'UNSUPPORTED_PAIR',
    });
  });

  it('charges the KRW leg, not the ETH it receives', async () => {
    const intent: Intent = { action: 'swap', asset: 'KRW', targetAsset: 'ETH', amountKrw: won(100_000n) };
    const plan = await planIntent(intent, ctx({ swapQuote: quote }));
    expect(plan.maxOutflowKrw).toBe(100_000n * 10n ** 18n);
  });

  it('wraps native ETH before selling it, and observes the native leg', async () => {
    const intent: Intent = {
      action: 'swap',
      asset: 'ETH',
      targetAsset: 'KRW',
      amountRaw: (5n * 10n ** 16n).toString(),
    };
    const plan = await planIntent(intent, ctx({ swapQuote: { amountOut: 246_000n * 10n ** 18n } }));

    expect(plan.steps).toHaveLength(3);
    expect(plan.steps[0]!.value).toBe(5n * 10n ** 16n);
    expect(plan.assets).toContain(NATIVE_ASSET);
    // Outflow is the native ETH; the WETH round-trips to zero inside the batch.
    expect(plan.maxOutflowKrw).toBe(250_000n * 10n ** 18n);
  });

  it('honours a custom slippage tolerance', async () => {
    const intent: Intent = { action: 'swap', asset: 'KRW', targetAsset: 'ETH', amountKrw: won(100_000n) };
    const plan = await planIntent(intent, ctx({ swapQuote: quote, slippageBps: 50 }));
    const swap = decodeFunctionData({ abi: miniV3ManagerAbi, data: plan.steps[1]!.data });
    expect(swap.args?.[3]).toBe((quote.amountOut * 9_950n) / 10_000n);
  });
});

describe('planIntent — step-up', () => {
  it('flags a plan at or above the step-up threshold', async () => {
    const intent: Intent = { action: 'transfer', amountKrw: won(500_000n), recipient: '영희' };
    const plan = await planIntent(intent, ctx({ stepUpKrw: 300_000n * 10n ** 18n }));
    expect(plan.requires2fa).toBe(true);
  });

  it('leaves a small plan alone', async () => {
    const intent: Intent = { action: 'transfer', amountKrw: won(5_600n), recipient: '영희' };
    const plan = await planIntent(intent, ctx({ stepUpKrw: 300_000n * 10n ** 18n }));
    expect(plan.requires2fa).toBe(false);
  });
});

describe('unit conversion', () => {
  it('round-trips won and wei', () => {
    const wei = krwToWei(500_000n * 10n ** 18n, KRW_PER_ETH);
    expect(wei).toBe(10n ** 17n);
    expect(weiToKrw(wei, KRW_PER_ETH)).toBe(500_000n * 10n ** 18n);
  });
});

describe('toCalls', () => {
  it('strips the UI labels the contract does not take', async () => {
    const intent: Intent = { action: 'transfer', amountKrw: won(1_000n), recipient: '영희' };
    const plan = await planIntent(intent, ctx());
    const calls = toCalls(plan);
    expect(calls[0]).toEqual({
      to: plan.steps[0]!.to as Address,
      value: plan.steps[0]!.value,
      data: plan.steps[0]!.data,
    });
    expect(Object.keys(calls[0]!)).toEqual(['to', 'value', 'data']);
  });
});

const UPBIT = getAddress('0x0000000000000000000000000000000000000b17');
const PRICES = { mweth: 5_000_000n * 10n ** 18n, mwbtc: 150_000_000n * 10n ** 18n };

describe('planIntent — exchange deposit (업비트 입금)', () => {
  it('sends KRW to the registered deposit address, never to one in the message', async () => {
    const intent: Intent = { action: 'exchange_deposit', venue: 'upbit', amountKrw: won(400_000n), recipient: YOUNGHEE };
    const plan = await planIntent(intent, ctx({ depositAddresses: { upbit: UPBIT }, stepUpKrw: 300_000n * 10n ** 18n }));
    const decoded = decodeFunctionData({ abi: mockKrwAbi, data: plan.steps[0]!.data });
    expect(decoded.args).toEqual([UPBIT, 400_000n * 10n ** 18n]);
    expect(plan.recipient?.address).toBe(UPBIT);
    expect(plan.requires2fa).toBe(true);
  });

  it('deposits bought BTC as the mWBTC token, priced like the oracle', async () => {
    const intent: Intent = { action: 'exchange_deposit', asset: 'BTC', amountKrw: won(150_000n) };
    const plan = await planIntent(intent, ctx({ depositAddresses: { upbit: UPBIT }, tokenKrwPerUnit: PRICES }));
    expect(plan.steps[0]!.to).toBe(DEPLOYMENT.mwbtc);
    const decoded = decodeFunctionData({ abi: mockKrwAbi, data: plan.steps[0]!.data });
    expect(decoded.args).toEqual([UPBIT, 100_000n]); // 0.001 BTC at 8 decimals
    expect(plan.maxOutflowKrw).toBe(150_000n * 10n ** 18n);
  });

  it('refuses when no deposit address is registered', async () => {
    const intent: Intent = { action: 'exchange_deposit', amountKrw: won(10_000n) };
    await expect(planIntent(intent, ctx())).rejects.toMatchObject({ code: 'NO_DEPOSIT_ADDRESS' });
  });
});

describe('planIntent — deposit address registration', () => {
  it('is a self-call that always requires 2FA, with nothing flowing out', async () => {
    const intent: Intent = { action: 'register_deposit_address', venue: 'upbit', recipient: UPBIT.toLowerCase() };
    const plan = await planIntent(intent, ctx({ stepUpKrw: 300_000n * 10n ** 18n }));
    expect(plan.steps[0]!.to).toBe(ACCOUNT);
    const decoded = decodeFunctionData({ abi: leviosaDelegateAbi, data: plan.steps[0]!.data });
    expect(decoded.functionName).toBe('registerDepositAddress');
    expect(decoded.args?.[0]).toBe(UPBIT);
    expect(plan.maxOutflowKrw).toBe(0n);
    expect(plan.requires2fa).toBe(true);
  });

  it('never resolves a name into a deposit address', async () => {
    const intent: Intent = { action: 'register_deposit_address', recipient: '영희' };
    await expect(planIntent(intent, ctx())).rejects.toMatchObject({ code: 'UNRESOLVED_RECIPIENT' });
  });
});

describe('planIntent — savings (예치)', () => {
  it('approves exactly the amount and deposits to the account itself', async () => {
    const plan = await planIntent({ action: 'savings_deposit', amountKrw: won(200_000n) }, ctx());
    const approve = decodeFunctionData({ abi: mockKrwAbi, data: plan.steps[0]!.data });
    expect(approve.args).toEqual([DEPLOYMENT.savingsVault, 200_000n * 10n ** 18n]);
    const deposit = decodeFunctionData({ abi: leviosaSavingsVaultAbi, data: plan.steps[1]!.data });
    expect(deposit.functionName).toBe('deposit');
    expect(deposit.args).toEqual([200_000n * 10n ** 18n, ACCOUNT]);
    expect(plan.maxOutflowKrw).toBe(200_000n * 10n ** 18n);
  });

  it('withdraws everything by redeeming all shares, to the account only', async () => {
    const plan = await planIntent({ action: 'savings_withdraw' }, ctx({ savingsShares: 123n }));
    const redeem = decodeFunctionData({ abi: leviosaSavingsVaultAbi, data: plan.steps[0]!.data });
    expect(redeem.functionName).toBe('redeem');
    expect(redeem.args).toEqual([123n, ACCOUNT, ACCOUNT]);
    expect(plan.maxOutflowKrw).toBe(0n);
  });

  it('refuses to withdraw from empty savings', async () => {
    await expect(planIntent({ action: 'savings_withdraw' }, ctx())).rejects.toMatchObject({ code: 'NOTHING_SAVED' });
  });
});

describe('planIntent — sponsored accounts send ETH as the mWETH token', () => {
  it('uses the token, not native value, when ethAsset is token', async () => {
    const intent: Intent = { action: 'transfer', asset: 'ETH', amountKrw: won(50_000n), recipient: '영희' };
    const plan = await planIntent(intent, ctx({ ethAsset: 'token', tokenKrwPerUnit: PRICES }));
    expect(plan.steps[0]!.to).toBe(DEPLOYMENT.mweth);
    expect(plan.steps[0]!.value).toBe(0n);
    expect(plan.maxOutflowKrw).toBe(50_000n * 10n ** 18n);
  });
});
