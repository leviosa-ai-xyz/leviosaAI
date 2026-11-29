import { encodeFunctionData, formatEther, type Address, type Hex } from 'viem';
import { leviosaDelegateAbi, leviosaLaunchRouterAbi } from './abi.js';
import { GIWA_SEPOLIA_CHAIN_ID } from './chain.js';
import type { Call, ExecutionPlan } from './planner.js';

const WAD = 10n ** 18n;

/** What a premium payment names as its token, so the indexer can tell it from a trade fee. */
export const PREMIUM_PAYMENT_TOKEN: Address = '0x5072656d69756d00000000000000000000000000';

export interface SessionGrant {
  key: Address;
  /** Unix seconds. The delegate refuses more than 30 days out. */
  expiresAt: bigint;
  /** Ceiling on one batch, in KRW (18dp). */
  maxPerTxKrw: bigint;
  /** Ceiling on one 24h window, in KRW (18dp). */
  maxDailyKrw: bigint;
}

interface AccountPlanContext {
  account: Address;
  nonce: bigint;
  deadline: bigint;
}

/**
 * The batch that lets `grant.key` trade for the account.
 *
 * A key that can spend the tier's step-up threshold in a day holds what the
 * second factor guards, so at that size the grant takes one, and the delegate
 * refuses it otherwise.
 */
export function planSessionGrant(ctx: AccountPlanContext & { grant: SessionGrant; stepUpKrw: bigint }): ExecutionPlan {
  const { account, grant, nonce, deadline, stepUpKrw } = ctx;
  const { key, expiresAt, maxPerTxKrw, maxDailyKrw } = grant;
  return {
    planId: crypto.randomUUID(),
    action: 'session_grant',
    summary: `Let the wallet trade on its own until ${new Date(Number(expiresAt) * 1000).toISOString().slice(0, 10)}`,
    steps: [
      {
        label: 'Grant the trading key',
        to: account,
        value: 0n,
        data: encodeFunctionData({
          abi: leviosaDelegateAbi,
          functionName: 'grantSession',
          args: [key, expiresAt, maxPerTxKrw, maxDailyKrw],
        }),
      },
    ],
    assets: [],
    maxOutflowKrw: 0n,
    requires2fa: stepUpKrw > 0n && maxDailyKrw >= stepUpKrw,
    nonce,
    deadline,
  };
}

/** The batch that ends the session on-chain. Only ever tightens the account. */
export function planSessionRevoke(ctx: AccountPlanContext): ExecutionPlan {
  const { account, nonce, deadline } = ctx;
  return {
    planId: crypto.randomUUID(),
    action: 'session_revoke',
    summary: 'Stop automated trading',
    steps: [
      {
        label: 'Revoke the trading key',
        to: account,
        value: 0n,
        data: encodeFunctionData({ abi: leviosaDelegateAbi, functionName: 'revokeSession' }),
      },
    ],
    assets: [],
    maxOutflowKrw: 0n,
    requires2fa: false,
    nonce,
    deadline,
  };
}

/** The batch that pays for premium, through the router so the vault receives it. */
export function planPremiumPayment(
  ctx: AccountPlanContext & { router: Address; wei: bigint; krwPerEth: bigint; stepUpKrw: bigint },
): ExecutionPlan {
  const { router, wei, krwPerEth, nonce, deadline, stepUpKrw } = ctx;
  const maxOutflowKrw = (wei * krwPerEth) / WAD;
  return {
    planId: crypto.randomUUID(),
    action: 'premium_subscribe',
    summary: `Pay ${formatEther(wei)} ETH for premium`,
    steps: [
      {
        label: `Pay ${formatEther(wei)} ETH`,
        to: router,
        value: wei,
        data: encodeFunctionData({
          abi: leviosaLaunchRouterAbi,
          functionName: 'payFee',
          args: [PREMIUM_PAYMENT_TOKEN],
        }),
      },
    ],
    assets: [],
    maxOutflowKrw,
    requires2fa: stepUpKrw > 0n && maxOutflowKrw >= stepUpKrw,
    nonce,
    deadline,
  };
}

/**
 * EIP-712 payload for a batch signed by the session key. The domain matches
 * {@link batchTypedData}, so a signature is good for one account only.
 */
export function sessionBatchTypedData(args: {
  account: Address;
  key: Address;
  calls: readonly Call[];
  nonce: bigint;
  deadline: bigint;
  chainId?: number;
}) {
  const { account, key, calls, nonce, deadline } = args;
  return {
    domain: {
      name: 'LeviosaDelegate',
      version: '1',
      chainId: args.chainId ?? GIWA_SEPOLIA_CHAIN_ID,
      verifyingContract: account,
    },
    types: {
      Call: [
        { name: 'to', type: 'address' },
        { name: 'value', type: 'uint256' },
        { name: 'data', type: 'bytes' },
      ],
      SessionBatch: [
        { name: 'key', type: 'address' },
        { name: 'calls', type: 'Call[]' },
        { name: 'nonce', type: 'uint256' },
        { name: 'deadline', type: 'uint256' },
      ],
    },
    primaryType: 'SessionBatch',
    message: { key, calls: [...calls], nonce, deadline },
  } as const;
}

/** Calldata a relayer sends to the account to run a session batch. */
export function encodeExecuteSession(args: {
  calls: readonly Call[];
  nonce: bigint;
  deadline: bigint;
  signature: Hex;
}): Hex {
  const { calls, nonce, deadline, signature } = args;
  return encodeFunctionData({
    abi: leviosaDelegateAbi,
    functionName: 'executeSession',
    args: [[...calls], nonce, deadline, signature],
  });
}
