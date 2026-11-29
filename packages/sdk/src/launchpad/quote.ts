import { decodeErrorResult, erc20Abi, encodeFunctionData, type Address, type Hex, type PublicClient } from 'viem';
import { simulateCalls } from 'viem/actions';
import { leviosaLaunchRouterAbi } from '../giwa/abi.js';
import { giwaPumpAbi, giwadotfunAbi, notusAbi, venueErrorsAbi } from './abi.js';
import { isDirectVenue, type LaunchMarket } from './market.js';
import type { LaunchpadNetwork } from './networks.js';
import { splitFee, venueBuyCall, venueSellCall } from './orders.js';

const WAD = 10n ** 18n;
/** Long enough for any node's clock; a quote never lands on-chain. */
const QUOTE_DEADLINE_SECONDS = 600n;

export interface LaunchQuote {
  /** ETH in for a buy, tokens in for a sale. */
  amountIn: bigint;
  /** Tokens reaching the wallet for a buy, ETH reaching it for a sale. */
  amountOut: bigint;
  /** Platform fee, in wei. */
  feeWei: bigint;
}

export type LaunchRevertCode =
  | 'SLIPPAGE'
  | 'FEE_CHANGED'
  | 'EXPIRED'
  | 'LAUNCH_RESTRICTED'
  | 'NOT_TRADABLE'
  | 'VENUE_NOT_ALLOWED'
  | 'REVERTED';

export class LaunchTradeError extends Error {
  readonly code: LaunchRevertCode;
  constructor(code: LaunchRevertCode, message: string) {
    super(message);
    this.name = 'LaunchTradeError';
    this.code = code;
  }
}

/**
 * Quotes a buy by running it.
 *
 * Half these launchpads have no view that prices a trade, and the ones that do
 * cannot see a token's transfer tax. Simulating the router call measures what
 * actually lands in the wallet, through the same code path the signed batch
 * takes, for every venue alike.
 */
export async function quoteBuy(
  client: PublicClient,
  network: LaunchpadNetwork,
  market: LaunchMarket,
  args: { account: Address; ethIn: bigint; feeBps: number },
): Promise<LaunchQuote> {
  const { account, ethIn, feeBps } = args;
  const { fee, net } = splitFee(ethIn, feeBps);

  if (isDirectVenue(market.venue)) {
    return { amountIn: ethIn, amountOut: await directBuyQuote(client, market, net), feeWei: fee };
  }

  const deadline = quoteDeadline();
  const { venue, curveFactory, data } = venueBuyCall(network, market, { account, net, deadline });
  const { results } = await simulateCalls(client, {
    account,
    // Quotes must work before the wallet is funded.
    stateOverrides: [{ address: account, balance: ethIn + WAD }],
    calls: [
      {
        to: network.router,
        value: ethIn,
        abi: leviosaLaunchRouterAbi,
        functionName: 'buy',
        args: [{ venue, curveFactory, token: market.token, minTokensOut: 0n, maxFeeBps: feeBps, deadline, data }],
      },
    ],
  });
  const result = results[0]!;
  if (result.status !== 'success') throw revertError(result.data, result.error);
  const [tokensOut, feeWei] = result.result as readonly [bigint, bigint];
  return { amountIn: ethIn, amountOut: tokensOut, feeWei };
}

/** Quotes a sale of tokens the account already holds, the same way. */
export async function quoteSell(
  client: PublicClient,
  network: LaunchpadNetwork,
  market: LaunchMarket,
  args: { account: Address; amount: bigint; feeBps: number },
): Promise<LaunchQuote> {
  const { account, amount, feeBps } = args;

  if (isDirectVenue(market.venue)) {
    const gross = await directSellQuote(client, market, amount);
    const { fee, net } = splitFee(gross, feeBps);
    return { amountIn: amount, amountOut: net, feeWei: fee };
  }

  const deadline = quoteDeadline();
  const { venue, curveFactory, data } = venueSellCall(network, market, { amount, deadline });
  const { results } = await simulateCalls(client, {
    account,
    calls: [
      {
        to: market.token,
        data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [network.router, amount] }),
      },
      {
        to: network.router,
        abi: leviosaLaunchRouterAbi,
        functionName: 'sell',
        args: [{ venue, curveFactory, token: market.token, amount, minEthOut: 0n, maxFeeBps: feeBps, deadline, data }],
      },
    ],
  });
  const approval = results[0]!;
  if (approval.status !== 'success') throw revertError(approval.data, approval.error);
  const sale = results[1]!;
  if (sale.status !== 'success') throw revertError(sale.data, sale.error);
  const [ethOut, feeWei] = sale.result as readonly [bigint, bigint];
  return { amountIn: amount, amountOut: ethOut, feeWei };
}

async function directBuyQuote(client: PublicClient, market: LaunchMarket, net: bigint): Promise<bigint> {
  const { venue, token } = market;
  switch (venue.kind) {
    case 'notus':
      return client.readContract({ address: venue.launchpad, abi: notusAbi, functionName: 'quoteBuy', args: [token, net] });
    case 'gm-curve':
      return client.readContract({ address: venue.pump, abi: giwaPumpAbi, functionName: 'quoteBuy', args: [token, net] });
    case 'gdf-curve': {
      const [tokensOut] = await client.readContract({
        address: venue.launchpad,
        abi: giwadotfunAbi,
        functionName: 'getBuyQuote',
        args: [token, net],
      });
      return tokensOut;
    }
    default:
      throw new Error(`${venue.kind} goes through the router.`);
  }
}

async function directSellQuote(client: PublicClient, market: LaunchMarket, amount: bigint): Promise<bigint> {
  const { venue, token } = market;
  switch (venue.kind) {
    case 'notus':
      return client.readContract({ address: venue.launchpad, abi: notusAbi, functionName: 'quoteSell', args: [token, amount] });
    case 'gm-curve':
      return client.readContract({ address: venue.pump, abi: giwaPumpAbi, functionName: 'quoteSell', args: [token, amount] });
    case 'gdf-curve': {
      const [ethOut] = await client.readContract({
        address: venue.launchpad,
        abi: giwadotfunAbi,
        functionName: 'getSellQuote',
        args: [token, amount],
      });
      return ethOut;
    }
    default:
      throw new Error(`${venue.kind} goes through the router.`);
  }
}

function quoteDeadline(): bigint {
  return BigInt(Math.floor(Date.now() / 1000)) + QUOTE_DEADLINE_SECONDS;
}

/** Finds revert data on a failed simulated call, wherever viem left it. */
function revertData(data: Hex | undefined, error: unknown): Hex | undefined {
  if (data && data !== '0x') return data;
  let current: unknown = error;
  for (let depth = 0; current && typeof current === 'object' && depth < 8; depth++) {
    const node = current as { raw?: unknown; data?: unknown; cause?: unknown };
    if (typeof node.raw === 'string' && node.raw.startsWith('0x')) return node.raw as Hex;
    if (typeof node.data === 'string' && node.data.startsWith('0x') && node.data !== '0x') return node.data as Hex;
    current = node.cause;
  }
  return undefined;
}

function revertError(data: Hex | undefined, error: unknown): LaunchTradeError {
  const raw = revertData(data, error);
  if (raw) return explainRevert(raw);
  return new LaunchTradeError('REVERTED', error instanceof Error ? error.message : 'The trade would revert.');
}

/** What a named error from the router or a venue means for the user. */
const NAMED_ERRORS: Readonly<Record<string, readonly [LaunchRevertCode, string]>> = {
  InsufficientTokensOut: ['SLIPPAGE', 'The price moved past your slippage limit.'],
  InsufficientEthOut: ['SLIPPAGE', 'The price moved past your slippage limit.'],
  Slippage: ['SLIPPAGE', 'The price moved past your slippage limit.'],
  FeeAboveAgreed: ['FEE_CHANGED', 'The platform fee changed after this order was built.'],
  Expired: ['EXPIRED', 'This order expired.'],
  VenueNotAllowed: ['VENUE_NOT_ALLOWED', 'This venue is not on the router.'],
  VenueFnNotAllowed: ['VENUE_NOT_ALLOWED', 'The router does not forward this call.'],
  RecipientNotAllowed: ['VENUE_NOT_ALLOWED', 'The router does not pay this recipient.'],
  ProtectedToken: ['VENUE_NOT_ALLOWED', 'This token is not a launchpad token.'],
  CurveNotVouched: ['VENUE_NOT_ALLOWED', 'The launchpad does not vouch for this venue.'],
  LaunchBlockBuyBlocked: ['LAUNCH_RESTRICTED', 'Only the creator can buy in the launch block.'],
  MaxWalletExceeded: ['LAUNCH_RESTRICTED', 'This is over the launch-window wallet limit.'],
  MaxTxExceeded: ['LAUNCH_RESTRICTED', 'This is over the launch-window buy limit.'],
  AlreadyGraduated: ['NOT_TRADABLE', 'This token has graduated off its curve.'],
  NotActive: ['NOT_TRADABLE', 'This market is not active.'],
  Paused: ['NOT_TRADABLE', 'This market is paused.'],
  InsufficientLiquidity: ['NOT_TRADABLE', 'There is not enough liquidity for this size.'],
  UnknownToken: ['NOT_TRADABLE', 'The launchpad does not know this token.'],
  // Gama.win
  BuyLimitExceeded: ['LAUNCH_RESTRICTED', "This is over the token's limit for one buy. Try a smaller amount."],
  MinimumNotMet: ['SLIPPAGE', 'The price moved past your slippage limit.'],
  SlippageExceeded: ['SLIPPAGE', 'The price moved past your slippage limit.'],
  DeadlineExpired: ['EXPIRED', 'This order expired.'],
  TradingClosed: ['NOT_TRADABLE', 'This curve has closed: the token is moving to its pool.'],
  InvalidRoute: ['NOT_TRADABLE', 'This token cannot trade on this venue right now.'],
  AmountTooLarge: ['NOT_TRADABLE', 'The curve cannot fill this size. Try a smaller amount.'],
  IncompleteFill: ['NOT_TRADABLE', 'The curve cannot fill this size. Try a smaller amount.'],
  AmountTooSmall: ['NOT_TRADABLE', 'This amount is too small to trade.'],
  // Vorda, and the router for an empty order
  ZeroAmount: ['NOT_TRADABLE', 'This amount is too small to trade.'],
  EnforcedPause: ['NOT_TRADABLE', 'This market is paused.'],
  InvalidParam: ['NOT_TRADABLE', 'The curve cannot fill this size. Try a smaller amount.'],
  InsufficientGasForMigration: ['REVERTED', 'This buy completes the curve, and moving the token to its pool needs more gas than the trade was given.'],
  // Soom
  UnknownLaunch: ['NOT_TRADABLE', 'The launchpad does not know this token.'],
  PartialFill: ['NOT_TRADABLE', 'The pool cannot fill this size. Try a smaller amount.'],
  AboveOpeningPrice: ['NOT_TRADABLE', 'The pool has no ETH left to pay for this sale.'],
  NotEnoughGas: ['REVERTED', "The trade was given too little gas for the launch's own checks."],
  NotVerified: [
    'LAUNCH_RESTRICTED',
    'This launch lets only Dojang-verified wallets buy right now, and Soom sees the router, which is not verified.',
  ],
  CapExceeded: ['LAUNCH_RESTRICTED', "This is over the launch's wallet cap, which every Leviosa wallet shares through the router."],
  ModuleRefused: ['LAUNCH_RESTRICTED', 'A rule this launch set refused the buy.'],
};

/** Reasons venues give as plain strings, tried in order. */
const REASON_PATTERNS: readonly (readonly [RegExp, LaunchRevertCode, string])[] = [
  // Custos: with the venue's floor at 1, this is a sale worth more than the launch has raised.
  [/SLIPPAGE_OR_RESERVE/, 'NOT_TRADABLE', 'The curve cannot pay out this much right now. Try a smaller amount.'],
  [/too little received|slippage|min tokens|min eth|min out|insufficient_output/i, 'SLIPPAGE', 'The price moved past your slippage limit.'],
  // A Gamapad curve quotes zero for an order bigger than the room left on it.
  [/buy quote/i, 'NOT_TRADABLE', 'The curve cannot fill this size. Try a smaller amount.'],
  [/deadline\/phase/i, 'NOT_TRADABLE', 'This token cannot trade on this venue right now.'],
  [/expired|deadline/i, 'EXPIRED', 'This order expired.'],
  [/graduat|not_active|phase|not ready/i, 'NOT_TRADABLE', 'This token cannot trade on this venue right now.'],
];

/**
 * Turns revert bytes into a sentence, unwrapping the router's `VenueCallFailed`
 * to reach what the launchpad itself said.
 */
export function explainRevert(data: Hex): LaunchTradeError {
  const decoded = decodeRevert(data);
  if (!decoded) return new LaunchTradeError('REVERTED', 'The trade would revert.');

  if (decoded.errorName === 'VenueCallFailed') return explainRevert(decoded.args[0] as Hex);
  // A Uniswap v4 pool manager wraps what its hook said, and Soom's hook what its module said.
  if (decoded.errorName === 'WrappedError') return explainRevert(decoded.args[2] as Hex);
  if (decoded.errorName === 'ModuleRefused') {
    const inner = explainRevert(decoded.args[1] as Hex);
    if (inner.code !== 'REVERTED') return inner;
  }
  if (decoded.errorName === 'Error') {
    const reason = String(decoded.args[0]);
    for (const [pattern, code, message] of REASON_PATTERNS) {
      if (pattern.test(reason)) return new LaunchTradeError(code, message);
    }
    return new LaunchTradeError('REVERTED', `The launchpad refused the trade: ${reason}.`);
  }
  const named = NAMED_ERRORS[decoded.errorName];
  if (named) return new LaunchTradeError(named[0], named[1]);
  return new LaunchTradeError('REVERTED', `The trade would revert: ${decoded.errorName}.`);
}

function decodeRevert(data: Hex): { errorName: string; args: readonly unknown[] } | null {
  for (const abi of [leviosaLaunchRouterAbi, venueErrorsAbi]) {
    try {
      const { errorName, args } = decodeErrorResult({ abi, data });
      return { errorName, args: (args ?? []) as readonly unknown[] };
    } catch {
      // Not this ABI's error; the next may know it.
    }
  }
  return null;
}
