import { decodeFunctionData, erc20Abi, isAddressEqual, parseAbi, type Abi, type Address, type Hex } from 'viem';
import { leviosaLaunchRouterAbi } from '../giwa/abi.js';
import { splitFee } from './orders.js';

/** How a batch trades on a launchpad it calls directly. */
const DIRECT_ABI = parseAbi([
  'function buy(address token, uint256 minTokensOut) payable',
  'function sell(address token, uint256 tokensIn, uint256 minEthOut)',
  'function buyTokens(address token, uint256 minOut) payable',
  'function sellTokens(address token, uint256 amount, uint256 minNativeOut)',
]);

/** One call of a batch. Amounts arrive as bigints from the SDK, strings over the wire. */
export interface BatchStep {
  to: Address;
  value: bigint | string;
  data: Hex;
}

/** The numbers a wallet shows for a launch trade, also over the wire. */
export interface ClaimedTrade {
  side: 'buy' | 'sell';
  token: Address;
  ethAmount: bigint | string;
  feeWei: bigint | string;
  feeBps: number;
  tokenAmount: bigint | string;
  minOut: bigint | string;
}

/** What a batch does, read from its calldata. */
export interface SignedTrade {
  side: 'buy' | 'sell';
  token: Address;
  /** ETH sent to buy, with any fee paid beside it. Zero on a sale. */
  ethIn: bigint;
  /** Tokens leaving the wallet. Zero on a buy. */
  tokensIn: bigint;
  /** The floor the chain enforces: tokens on a buy, ETH on a sale. */
  minOut: bigint;
  /** Paid through `payFee` beside a direct trade. */
  feePaid: bigint;
  /** The ceiling signed into a router order. Null on a direct trade. */
  maxFeeBps: number | null;
  /** Tokens approved for a sale. */
  approved: bigint;
}

function decode(data: Hex): { functionName: string; args: readonly unknown[] } | null {
  for (const abi of [leviosaLaunchRouterAbi, DIRECT_ABI, erc20Abi] as readonly Abi[]) {
    try {
      const { functionName, args } = decodeFunctionData({ abi, data });
      return { functionName, args: args ?? [] };
    } catch {
      // Not this ABI.
    }
  }
  return null;
}

/**
 * Reads a launch batch back from the bytes being signed, so a wallet can show
 * them instead of taking the server's word. Returns null for a batch with
 * anything in it besides a launch trade. Which contracts it may reach, and who
 * may be paid, the delegate and the router enforce on-chain. The floor is the
 * one number only the signer can check.
 */
export function readLaunchBatch(steps: readonly BatchStep[]): SignedTrade | null {
  let trade: Omit<SignedTrade, 'feePaid' | 'approved'> | null = null;
  let feePaid = 0n;
  let approved = 0n;

  for (const step of steps) {
    const call = decode(step.data);
    if (!call) return null;
    const value = BigInt(step.value);

    switch (call.functionName) {
      case 'approve':
        approved = call.args[1] as bigint;
        break;
      case 'payFee':
        feePaid += value;
        break;
      case 'buy': {
        if (trade) return null;
        const [first, minOut] = call.args;
        if (typeof first === 'string') {
          trade = { side: 'buy', token: first as Address, tokensIn: 0n, minOut: minOut as bigint, ethIn: value, maxFeeBps: null };
        } else {
          const order = first as { token: Address; minTokensOut: bigint; maxFeeBps: number };
          trade = { side: 'buy', token: order.token, tokensIn: 0n, minOut: order.minTokensOut, ethIn: value, maxFeeBps: order.maxFeeBps };
        }
        break;
      }
      case 'buyTokens':
        if (trade) return null;
        trade = { side: 'buy', token: call.args[0] as Address, tokensIn: 0n, minOut: call.args[1] as bigint, ethIn: value, maxFeeBps: null };
        break;
      case 'sell': {
        if (trade) return null;
        const [first, tokensIn, minOut] = call.args;
        if (typeof first === 'string') {
          trade = { side: 'sell', token: first as Address, tokensIn: tokensIn as bigint, minOut: minOut as bigint, ethIn: 0n, maxFeeBps: null };
        } else {
          const order = first as { token: Address; amount: bigint; minEthOut: bigint; maxFeeBps: number };
          trade = { side: 'sell', token: order.token, tokensIn: order.amount, minOut: order.minEthOut, ethIn: 0n, maxFeeBps: order.maxFeeBps };
        }
        break;
      }
      case 'sellTokens':
        if (trade) return null;
        trade = { side: 'sell', token: call.args[0] as Address, tokensIn: call.args[1] as bigint, minOut: call.args[2] as bigint, ethIn: 0n, maxFeeBps: null };
        break;
      default:
        return null;
    }
  }
  return trade ? { ...trade, feePaid, approved } : null;
}

/** True when a batch does exactly what the numbers beside it claim. */
export function batchMatchesTrade(steps: readonly BatchStep[], claimed: ClaimedTrade): boolean {
  const read = readLaunchBatch(steps);
  if (!read || read.side !== claimed.side || !isAddressEqual(read.token, claimed.token)) return false;
  if (read.minOut !== BigInt(claimed.minOut)) return false;

  const feeWei = BigInt(claimed.feeWei);
  if (read.maxFeeBps !== null && read.maxFeeBps !== claimed.feeBps) return false;
  if (read.maxFeeBps === null && read.feePaid !== feeWei) return false;

  if (read.side === 'sell') {
    if (read.tokensIn !== BigInt(claimed.tokenAmount)) return false;
    return read.approved === 0n || read.approved === read.tokensIn;
  }
  const ethIn = read.ethIn + read.feePaid;
  if (ethIn !== BigInt(claimed.ethAmount)) return false;
  return read.maxFeeBps === null || splitFee(ethIn, read.maxFeeBps).fee === feeWei;
}
