import { encodeFunctionData, erc20Abi, zeroAddress, zeroHash, type Address, type Hex } from 'viem';
import { optionsTokenAbi, positionManagerAbi, settleManagerAbi, usdcFaucetAbi } from './abi.js';
import { CALLPUT_CONTRACTS, CALLPUT_UNDERLYINGS, DEFAULT_MIN_FILL_RATIO, type UnderlyingSymbol } from './giwa.js';
import { decodePositionId } from './ids.js';
import type { SpreadStrategy } from './spreads.js';

/** One call for the user's wallet. `value` is wei; the open and close carry the keeper's execution fee. */
export interface OptionsCall {
  to: Address;
  data: Hex;
  value: bigint;
}

export interface OpenSpread {
  symbol: UnderlyingSymbol;
  strategy: SpreadStrategy;
  longLegId: Hex;
  shortLegId: Hex;
  sizeRaw: bigint;
  amountInRaw: bigint;
  executionFeeWei: bigint;
  /** A fill below this share of the size is refused. */
  minFillRatio?: number;
}

/**
 * The open request for a bought spread: leg 0 is bought, leg 1 sold, both the
 * same type. Pays `amountIn` USDC (approved to the Controller first) and the
 * execution fee in ETH; the keeper fills or cancels it within minutes.
 */
export function openSpreadCall(order: OpenSpread): OptionsCall {
  const isCall = order.strategy === 'BuyCallSpread';
  const ratio = Math.min(1, Math.max(0.01, order.minFillRatio ?? DEFAULT_MIN_FILL_RATIO));
  const minSize = (order.sizeRaw * BigInt(Math.floor(ratio * 10_000))) / 10_000n;
  return {
    to: CALLPUT_CONTRACTS.positionManager,
    value: order.executionFeeWei,
    data: encodeFunctionData({
      abi: positionManagerAbi,
      functionName: 'createOpenPosition',
      args: [
        CALLPUT_UNDERLYINGS[order.symbol].index,
        2,
        [true, false, false, false],
        [order.longLegId, order.shortLegId, zeroHash, zeroHash],
        [isCall, isCall, false, false],
        minSize,
        [CALLPUT_CONTRACTS.usdc],
        order.amountInRaw,
        0n,
        zeroAddress,
      ],
    }),
  };
}

/** Sells a held position back before expiry, for at least `minAmountOutRaw` USDC. */
export function closeSpreadCall(positionId: bigint, sizeRaw: bigint, minAmountOutRaw: bigint, executionFeeWei: bigint): OptionsCall {
  const { index } = decodePositionId(positionId);
  return {
    to: CALLPUT_CONTRACTS.positionManager,
    value: executionFeeWei,
    data: encodeFunctionData({
      abi: positionManagerAbi,
      functionName: 'createClosePosition',
      args: [index, positionId, sizeRaw, [CALLPUT_CONTRACTS.usdc], minAmountOutRaw, 0n, false],
    }),
  };
}

/** Collects an expired position's payout in USDC. Paid straight to the wallet, no swap. */
export function settleSpreadCall(positionId: bigint): OptionsCall {
  const { index } = decodePositionId(positionId);
  return {
    to: CALLPUT_CONTRACTS.settleManager,
    value: 0n,
    data: encodeFunctionData({ abi: settleManagerAbi, functionName: 'settlePosition', args: [[CALLPUT_CONTRACTS.usdc], index, positionId, 0n, false] }),
  };
}

/** Lets the Controller take an open's USDC: exactly the amount, not unlimited. */
export function approveUsdcCall(amountRaw: bigint): OptionsCall {
  return {
    to: CALLPUT_CONTRACTS.usdc,
    value: 0n,
    data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [CALLPUT_CONTRACTS.controller, amountRaw] }),
  };
}

/** Lets the Controller move this asset's position tokens, which a close and a settlement need. */
export function approvePositionsCall(symbol: UnderlyingSymbol): OptionsCall {
  return {
    to: CALLPUT_UNDERLYINGS[symbol].optionsToken,
    value: 0n,
    data: encodeFunctionData({ abi: optionsTokenAbi, functionName: 'setApprovalForAll', args: [CALLPUT_CONTRACTS.controller, true] }),
  };
}

/** CallPut's test USDC faucet. */
export function faucetClaimCall(): OptionsCall {
  return { to: CALLPUT_CONTRACTS.usdcFaucet, value: 0n, data: encodeFunctionData({ abi: usdcFaucetAbi, functionName: 'claim' }) };
}
