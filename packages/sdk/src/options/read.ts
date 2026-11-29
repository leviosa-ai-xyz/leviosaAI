import { decodeEventLog, erc20Abi, type Address, type Hex, type Log, type PublicClient } from 'viem';
import { optionsTokenAbi, positionManagerAbi, usdcFaucetAbi } from './abi.js';
import { CALLPUT_CONTRACTS, CALLPUT_UNDERLYINGS, EXECUTION_FEE_FALLBACK_WEI, EXECUTION_FEE_MAX_WEI, UNDERLYING_SYMBOLS, type UnderlyingSymbol } from './giwa.js';
import { decodePositionId, type OptionType } from './ids.js';

/** The keeper's ETH fee for an open or close request, refused when it reads absurdly high. */
export async function readExecutionFee(client: PublicClient): Promise<bigint> {
  const fee = await client
    .readContract({ address: CALLPUT_CONTRACTS.positionManager, abi: positionManagerAbi, functionName: 'executionFee' })
    .catch(() => EXECUTION_FEE_FALLBACK_WEI);
  if (fee > EXECUTION_FEE_MAX_WEI) throw new Error(`CallPut execution fee ${fee} wei is above the ${EXECUTION_FEE_MAX_WEI} wei limit`);
  return fee;
}

export interface OptionsWallet {
  ethWei: bigint;
  usdcRaw: bigint;
  /** USDC the Controller may take for an open. */
  allowanceRaw: bigint;
  faucet: { amountRaw: bigint; cooldownSeconds: number; /** Unix seconds it serves this wallet again; null when it can now. */ nextAt: number | null };
}

export async function readOptionsWallet(client: PublicClient, account: Address, nowSec = Math.floor(Date.now() / 1000)): Promise<OptionsWallet> {
  const usdc = CALLPUT_CONTRACTS.usdc;
  const faucet = CALLPUT_CONTRACTS.usdcFaucet;
  const [ethWei, usdcRaw, allowanceRaw, amountRaw, cooldown, lastClaimAt] = await Promise.all([
    client.getBalance({ address: account }),
    client.readContract({ address: usdc, abi: erc20Abi, functionName: 'balanceOf', args: [account] }),
    client.readContract({ address: usdc, abi: erc20Abi, functionName: 'allowance', args: [account, CALLPUT_CONTRACTS.controller] }),
    client.readContract({ address: faucet, abi: usdcFaucetAbi, functionName: 'dispenseAmount' }),
    client.readContract({ address: faucet, abi: usdcFaucetAbi, functionName: 'cooldown' }),
    client.readContract({ address: faucet, abi: usdcFaucetAbi, functionName: 'lastClaimAt', args: [account] }),
  ]);
  const next = lastClaimAt === 0n ? 0 : Number(lastClaimAt + cooldown);
  return { ethWei, usdcRaw, allowanceRaw, faucet: { amountRaw, cooldownSeconds: Number(cooldown), nextAt: next > nowSec ? next : null } };
}

export interface HeldSpread {
  symbol: UnderlyingSymbol;
  positionId: bigint;
  sizeRaw: bigint;
  isLong: boolean;
  type: OptionType;
  strike: number;
  pairStrike: number;
  expiry: number;
  /** Whether the Controller may move this asset's position tokens (a close and a settlement need it). */
  approved: boolean;
}

/** Every spread the wallet holds, across all of CallPut's GIWA underlyings. */
export async function readHeldSpreads(client: PublicClient, account: Address): Promise<HeldSpread[]> {
  const per = await Promise.all(
    UNDERLYING_SYMBOLS.map(async (symbol) => {
      const token = CALLPUT_UNDERLYINGS[symbol].optionsToken;
      const ids = await client.readContract({ address: token, abi: optionsTokenAbi, functionName: 'tokensByAccount', args: [account] });
      if (ids.length === 0) return [];
      const [balances, approved] = await Promise.all([
        client.readContract({ address: token, abi: optionsTokenAbi, functionName: 'balanceOfBatch', args: [ids.map(() => account), ids] }),
        client.readContract({ address: token, abi: optionsTokenAbi, functionName: 'isApprovedForAll', args: [account, CALLPUT_CONTRACTS.controller] }),
      ]);
      return ids.flatMap((positionId, i): HeldSpread[] => {
        const sizeRaw = balances[i] ?? 0n;
        if (sizeRaw === 0n) return [];
        const d = decodePositionId(positionId);
        return [{ symbol, positionId, sizeRaw, isLong: d.isLong, type: d.type, strike: d.strike, pairStrike: d.pairStrike, expiry: d.expiry, approved }];
      });
    }),
  );
  return per.flat();
}

export type RequestStatus = 'pending' | 'cancelled' | 'executed';

export interface RequestReading {
  account: Address;
  status: RequestStatus;
  positionId: bigint;
  /** Open: the size filled. Close: the USDC paid out. */
  filledRaw: bigint;
  /** Open: the USDC put in. */
  amountInRaw: bigint;
}

const STATUS: Record<number, RequestStatus> = { 0: 'pending', 1: 'cancelled', 2: 'executed' };

export async function readRequest(client: PublicClient, key: Hex, isOpen: boolean): Promise<RequestReading> {
  if (isOpen) {
    const r = await client.readContract({ address: CALLPUT_CONTRACTS.positionManager, abi: positionManagerAbi, functionName: 'openPositionRequests', args: [key] });
    return { account: r[0], status: STATUS[r[9]] ?? 'pending', positionId: r[3], filledRaw: r[10], amountInRaw: r[5] };
  }
  const r = await client.readContract({ address: CALLPUT_CONTRACTS.positionManager, abi: positionManagerAbi, functionName: 'closePositionRequests', args: [key] });
  return { account: r[0], status: STATUS[r[9]] ?? 'pending', positionId: r[3], filledRaw: r[10], amountInRaw: 0n };
}

/**
 * The request key a landed open or close carries, from its receipt's logs:
 * the transaction hash alone does not say whether the keeper filled it.
 */
export function requestKeyFrom(logs: readonly Pick<Log, 'address' | 'data' | 'topics'>[], account: Address): { key: Hex; isOpen: boolean } | null {
  for (const log of logs) {
    if (log.address.toLowerCase() !== CALLPUT_CONTRACTS.positionManager.toLowerCase()) continue;
    try {
      const e = decodeEventLog({ abi: positionManagerAbi, eventName: 'GenerateRequestKey', data: log.data, topics: log.topics as [Hex, ...Hex[]] });
      if (e.args.account.toLowerCase() === account.toLowerCase()) return { key: e.args.key, isOpen: e.args.isOpen };
    } catch {
      // another event of the same contract
    }
  }
  return null;
}
