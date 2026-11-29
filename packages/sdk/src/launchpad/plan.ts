import { formatEther, formatUnits, type Address } from 'viem';
import { PlanError, type ExecutionPlan } from '../giwa/planner.js';
import { type LaunchMarket } from './market.js';
import { LAUNCHPAD_NAMES, type LaunchpadNetwork } from './networks.js';
import { buySteps, sellSteps, splitFee } from './orders.js';

const WAD = 10n ** 18n;
const BPS = 10_000n;
export const DEFAULT_SLIPPAGE_BPS = 300;
/** Above this a "slippage limit" is no limit. Launch tokens move fast, but not 50%. */
export const MAX_SLIPPAGE_BPS = 5_000;

export interface LaunchPlanContext {
  network: LaunchpadNetwork;
  market: LaunchMarket;
  token: { address: Address; symbol: string; decimals: number };
  account: Address;
  /** KRW (18dp) per whole ETH, from `KrwOracle`: what the delegate values outflow at. */
  krwPerEth: bigint;
  nonce: bigint;
  deadline: bigint;
  stepUpKrw?: bigint;
  /** Defaults to {@link DEFAULT_SLIPPAGE_BPS}. */
  slippageBps?: number;
}

function floorAfterSlippage(amount: bigint, slippageBps: number): bigint {
  if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps > MAX_SLIPPAGE_BPS) {
    throw new PlanError('MISSING_QUOTE', `Slippage must be between 0 and ${MAX_SLIPPAGE_BPS} bps.`);
  }
  return (amount * (BPS - BigInt(slippageBps))) / BPS;
}

function shortAmount(amount: bigint, decimals: number): string {
  const [whole, fraction = ''] = formatUnits(amount, decimals).split('.');
  const trimmed = fraction.slice(0, 4).replace(/0+$/, '');
  return trimmed ? `${whole}.${trimmed}` : whole!;
}

/**
 * Builds the batch for a buy.
 *
 * `maxOutflowKrw` is the ETH sent, priced exactly as the delegate will price it.
 * It is signed, so the wallet cannot be walked into spending more than it saw.
 */
export function planLaunchBuy(
  ctx: LaunchPlanContext & { ethIn: bigint; feeBps: number; expectedTokensOut: bigint },
): ExecutionPlan {
  const { network, market, token, account, ethIn, feeBps, expectedTokensOut, krwPerEth, deadline, stepUpKrw } = ctx;
  const slippageBps = ctx.slippageBps ?? DEFAULT_SLIPPAGE_BPS;
  if (ethIn <= 0n) throw new PlanError('MISSING_AMOUNT', 'A buy needs an amount.');
  if (expectedTokensOut <= 0n) throw new PlanError('MISSING_QUOTE', 'A buy needs a live quote.');

  const minTokensOut = floorAfterSlippage(expectedTokensOut, slippageBps);
  if (minTokensOut === 0n) throw new PlanError('MISSING_QUOTE', 'The quote is too small to protect with a floor.');
  const { fee } = splitFee(ethIn, feeBps);
  const maxOutflowKrw = (ethIn * krwPerEth) / WAD;
  const name = LAUNCHPAD_NAMES[market.launchpad];

  return {
    planId: crypto.randomUUID(),
    action: 'launch_buy',
    summary:
      `Buy about ${shortAmount(expectedTokensOut, token.decimals)} ${token.symbol} ` +
      `for ${formatEther(ethIn)} ETH on ${name} (${formatEther(fee)} ETH fee)`,
    steps: buySteps({ network, market, symbol: token.symbol, account, ethIn, minTokensOut, feeBps, deadline }),
    assets: [],
    maxOutflowKrw,
    requires2fa: stepUpKrw !== undefined && stepUpKrw > 0n && maxOutflowKrw >= stepUpKrw,
    nonce: ctx.nonce,
    deadline,
    launch: {
      side: 'buy',
      launchpad: name,
      token: token.address,
      symbol: token.symbol,
      decimals: token.decimals,
      ethAmount: ethIn,
      feeWei: fee,
      feeBps,
      tokenAmount: expectedTokensOut,
      minOut: minTokensOut,
      slippageBps,
    },
  };
}

/**
 * Builds the batch for a sale.
 *
 * A launch token has no KRW feed and the wallet gains ETH, so nothing counts
 * against its spending limit and the ceiling is zero.
 */
export function planLaunchSell(
  ctx: LaunchPlanContext & { amount: bigint; feeBps: number; expectedEthOut: bigint; feeWei: bigint },
): ExecutionPlan {
  const { network, market, token, amount, feeBps, expectedEthOut, feeWei, deadline } = ctx;
  const slippageBps = ctx.slippageBps ?? DEFAULT_SLIPPAGE_BPS;
  if (amount <= 0n) throw new PlanError('MISSING_AMOUNT', 'A sale needs an amount.');
  if (expectedEthOut <= 0n) throw new PlanError('MISSING_QUOTE', 'A sale needs a live quote.');

  const minEthOut = floorAfterSlippage(expectedEthOut, slippageBps);
  if (minEthOut === 0n) throw new PlanError('MISSING_QUOTE', 'The quote is too small to protect with a floor.');
  const name = LAUNCHPAD_NAMES[market.launchpad];

  return {
    planId: crypto.randomUUID(),
    action: 'launch_sell',
    summary:
      `Sell ${shortAmount(amount, token.decimals)} ${token.symbol} ` +
      `for about ${formatEther(expectedEthOut)} ETH on ${name}`,
    steps: sellSteps({
      network,
      market,
      symbol: token.symbol,
      decimals: token.decimals,
      amount,
      minEthOut,
      feeBps,
      feeWei,
      deadline,
    }),
    assets: [],
    maxOutflowKrw: 0n,
    requires2fa: false,
    nonce: ctx.nonce,
    deadline,
    launch: {
      side: 'sell',
      launchpad: name,
      token: token.address,
      symbol: token.symbol,
      decimals: token.decimals,
      ethAmount: expectedEthOut,
      feeWei,
      feeBps,
      tokenAmount: amount,
      minOut: minEthOut,
      slippageBps,
    },
  };
}
