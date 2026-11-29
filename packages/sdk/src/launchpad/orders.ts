import { encodeFunctionData, erc20Abi, formatEther, formatUnits, zeroAddress, type Address, type Hex } from 'viem';
import { leviosaLaunchRouterAbi } from '../giwa/abi.js';
import type { PlanStep } from '../giwa/planner.js';
import {
  ammoraAdapterAbi,
  ammoraRouterAbi,
  custosLaunchpadAbi,
  floor1MarketAbi,
  gamaCurveAbi,
  gamaLaunchpadAbi,
  gamaRouterAbi,
  gamaWinRouterAbi,
  giwaPumpAbi,
  giwaPumpPoolAbi,
  giwaToolsAbi,
  giwadotfunAbi,
  infinityAdapterAbi,
  joseonCurveAbi,
  notusAbi,
  soomRouterAbi,
  swapRouter02Abi,
  swapRouterAbi,
  v2RouterAbi,
  vordaLaunchpadAbi,
} from './abi.js';
import { isDirectVenue, venueFactory, type LaunchMarket, type LaunchVenue } from './market.js';
import type { LaunchpadNetwork } from './networks.js';

const BPS = 10_000n;
/**
 * Venue-side floor. The real one is the router's, measured in the wallet, which
 * a transfer tax cannot slip past. A few venues reject a floor of exactly zero.
 */
const VENUE_MIN = 1n;
/** Price limits a v4 swap needs: `MIN_SQRT_PRICE + 1` and `MAX_SQRT_PRICE - 1`. */
const MIN_SQRT_LIMIT = 4295128740n;
const MAX_SQRT_LIMIT = 1461446703485210103287273052203988822378723970341n;

export interface VenueCall {
  venue: Address;
  /** Launchpad factory vouching for `venue`, or zero for a fixed venue. */
  curveFactory: Address;
  data: Hex;
}

/** Splits a gross ETH amount exactly as the router does. */
export function splitFee(ethIn: bigint, feeBps: number): { fee: bigint; net: bigint } {
  const fee = (ethIn * BigInt(feeBps)) / BPS;
  return { fee, net: ethIn - fee };
}

/** The contract the wallet hands tokens to when selling. Zero means no approval. */
function sellSpender(network: LaunchpadNetwork, venue: LaunchVenue): Address | null {
  switch (venue.kind) {
    case 'notus':
      return venue.launchpad;
    case 'gm-curve':
      return venue.pump;
    case 'gdf-curve':
      return null; // Its sale burns the tokens.
    default:
      return network.router;
  }
}

/** The call a venue receives for a buy, once the router has taken its fee. */
export function venueBuyCall(
  network: LaunchpadNetwork,
  market: LaunchMarket,
  args: { account: Address; net: bigint; deadline: bigint },
): VenueCall {
  const { venue, token } = market;
  const { account, net, deadline } = args;
  const curveFactory = venueFactory(network, venue);
  const call = (to: Address, data: Hex): VenueCall => ({ venue: to, curveFactory, data });

  switch (venue.kind) {
    case 'gama-curve':
      return call(
        venue.curve,
        encodeFunctionData({
          abi: gamaCurveAbi,
          functionName: 'buy',
          // No partial fills: a refund would need a rate floor the plan does not carry.
          args: [VENUE_MIN, deadline, false, 0n, venue.maxTotalFeeBps],
        }),
      );
    case 'gama-pool':
      return call(
        venue.router,
        encodeFunctionData({
          abi: gamaRouterAbi,
          functionName: 'dexBuy',
          args: [token, VENUE_MIN, deadline, venue.maxTotalFeeBps, venue.dexProtocolFee, MIN_SQRT_LIMIT],
        }),
      );
    case 'v3-router02':
      return call(
        venue.router,
        encodeFunctionData({
          abi: swapRouter02Abi,
          functionName: 'multicall',
          args: [
            [
              encodeFunctionData({
                abi: swapRouter02Abi,
                functionName: 'exactInputSingle',
                args: [
                  {
                    tokenIn: network.weth,
                    tokenOut: token,
                    fee: venue.fee,
                    recipient: account,
                    amountIn: net,
                    amountOutMinimum: VENUE_MIN,
                    sqrtPriceLimitX96: 0n,
                  },
                ],
              }),
              // `amountIn` is fixed in the calldata. If the fee drops after signing,
              // more ETH arrives than the swap uses; this sends the rest back.
              encodeFunctionData({ abi: swapRouter02Abi, functionName: 'refundETH' }),
            ],
          ],
        }),
      );
    case 'v3-router':
      return call(
        venue.router,
        encodeFunctionData({
          abi: swapRouterAbi,
          functionName: 'multicall',
          args: [
            [
              encodeFunctionData({
                abi: swapRouterAbi,
                functionName: 'exactInputSingle',
                args: [
                  {
                    tokenIn: network.weth,
                    tokenOut: token,
                    fee: venue.fee,
                    recipient: account,
                    deadline,
                    amountIn: net,
                    amountOutMinimum: VENUE_MIN,
                    sqrtPriceLimitX96: 0n,
                  },
                ],
              }),
              encodeFunctionData({ abi: swapRouterAbi, functionName: 'refundETH' }),
            ],
          ],
        }),
      );
    case 'v2-router':
    // A tax on the way out of the pair leaves the pair's own accounting whole.
    case 'v2-router-fot':
      return call(
        venue.router,
        encodeFunctionData({
          abi: v2RouterAbi,
          functionName: 'swapExactETHForTokens',
          args: [VENUE_MIN, [venue.weth, token], account, deadline],
        }),
      );
    case 'joseon-curve':
      return call(
        venue.curve,
        encodeFunctionData({ abi: joseonCurveAbi, functionName: 'buy', args: [VENUE_MIN, deadline] }),
      );
    case 'floor1':
      return call(
        venue.market,
        encodeFunctionData({ abi: floor1MarketAbi, functionName: 'buyWithEth', args: [token, VENUE_MIN] }),
      );
    case 'gm-pool':
      return call(
        venue.pool,
        encodeFunctionData({ abi: giwaPumpPoolAbi, functionName: 'buy', args: [VENUE_MIN, account] }),
      );
    case 'giwatools':
      return call(
        venue.launchpad,
        encodeFunctionData({ abi: giwaToolsAbi, functionName: 'buy', args: [token, VENUE_MIN] }),
      );
    case 'gamalaunchpad':
      return call(
        venue.launchpad,
        encodeFunctionData({ abi: gamaLaunchpadAbi, functionName: 'buy', args: [token, VENUE_MIN] }),
      );
    case 'ammora-curve':
      return call(
        venue.adapter,
        encodeFunctionData({ abi: ammoraAdapterAbi, functionName: 'buy', args: [account, VENUE_MIN, venue.curve] }),
      );
    case 'ammora-pool':
      return call(
        venue.router,
        encodeFunctionData({
          abi: ammoraRouterAbi,
          functionName: 'swapPoolExactInNative',
          args: [venue.pool, VENUE_MIN, account, deadline, zeroAddress],
        }),
      );
    case 'giwater':
      return call(
        venue.adapter,
        encodeFunctionData({ abi: infinityAdapterAbi, functionName: 'buy', args: [account, VENUE_MIN, venue.key] }),
      );
    case 'gamawin':
      return call(venue.router, gamaWinTrade(zeroAddress, token, token, net, deadline));
    case 'custos':
      return call(
        venue.launchpad,
        encodeFunctionData({ abi: custosLaunchpadAbi, functionName: 'buy', args: [BigInt(venue.id), VENUE_MIN] }),
      );
    case 'vorda':
      return call(
        venue.launchpad,
        // No referrer: Vorda binds the router to the first one named, for every wallet behind it.
        encodeFunctionData({ abi: vordaLaunchpadAbi, functionName: 'buy', args: [token, VENUE_MIN, zeroAddress] }),
      );
    case 'soom':
      return call(
        venue.router,
        // Paid to the wallet, so it earns any holder rewards from the first block; Soom refunds its caller.
        encodeFunctionData({ abi: soomRouterAbi, functionName: 'buy', args: [token, VENUE_MIN, account, deadline] }),
      );
    case 'notus':
    case 'gm-curve':
    case 'gdf-curve':
      throw new Error(`${venue.kind} is traded directly, not through the router.`);
    default: {
      const never: never = venue;
      throw new Error(`Unknown venue: ${JSON.stringify(never)}`);
    }
  }
}

/**
 * The call a venue receives for a sale. Proceeds must reach the router, which
 * refuses any other recipient and unwraps what a DEX router pays in WETH.
 */
export function venueSellCall(
  network: LaunchpadNetwork,
  market: LaunchMarket,
  args: { amount: bigint; deadline: bigint },
): VenueCall {
  const { venue, token } = market;
  const { amount, deadline } = args;
  const router = network.router;
  const curveFactory = venueFactory(network, venue);
  const call = (to: Address, data: Hex): VenueCall => ({ venue: to, curveFactory, data });

  switch (venue.kind) {
    case 'gama-curve':
      return call(
        venue.curve,
        encodeFunctionData({
          abi: gamaCurveAbi,
          functionName: 'sell',
          args: [amount, VENUE_MIN, deadline, venue.maxTotalFeeBps],
        }),
      );
    case 'gama-pool':
      return call(
        venue.router,
        encodeFunctionData({
          abi: gamaRouterAbi,
          functionName: 'dexSell',
          args: [token, amount, VENUE_MIN, deadline, venue.maxTotalFeeBps, venue.dexProtocolFee, MAX_SQRT_LIMIT],
        }),
      );
    case 'v3-router02':
      return call(
        venue.router,
        encodeFunctionData({
          abi: swapRouter02Abi,
          functionName: 'exactInputSingle',
          args: [
            {
              tokenIn: token,
              tokenOut: network.weth,
              fee: venue.fee,
              recipient: router,
              amountIn: amount,
              amountOutMinimum: VENUE_MIN,
              sqrtPriceLimitX96: 0n,
            },
          ],
        }),
      );
    case 'v3-router':
      return call(
        venue.router,
        encodeFunctionData({
          abi: swapRouterAbi,
          functionName: 'exactInputSingle',
          args: [
            {
              tokenIn: token,
              tokenOut: network.weth,
              fee: venue.fee,
              recipient: router,
              deadline,
              amountIn: amount,
              amountOutMinimum: VENUE_MIN,
              sqrtPriceLimitX96: 0n,
            },
          ],
        }),
      );
    case 'v2-router':
      return call(
        venue.router,
        encodeFunctionData({
          abi: v2RouterAbi,
          functionName: 'swapExactTokensForETH',
          args: [amount, VENUE_MIN, [token, venue.weth], router, deadline],
        }),
      );
    case 'v2-router-fot':
      return call(
        venue.router,
        encodeFunctionData({
          abi: v2RouterAbi,
          functionName: 'swapExactTokensForETHSupportingFeeOnTransferTokens',
          args: [amount, VENUE_MIN, [token, venue.weth], router, deadline],
        }),
      );
    case 'joseon-curve':
      return call(
        venue.curve,
        encodeFunctionData({ abi: joseonCurveAbi, functionName: 'sell', args: [amount, VENUE_MIN, deadline] }),
      );
    case 'floor1':
      return call(
        venue.market,
        encodeFunctionData({ abi: floor1MarketAbi, functionName: 'sellToEth', args: [token, amount, VENUE_MIN] }),
      );
    case 'gm-pool':
      return call(
        venue.pool,
        encodeFunctionData({ abi: giwaPumpPoolAbi, functionName: 'sell', args: [amount, VENUE_MIN, router] }),
      );
    case 'giwatools':
      return call(
        venue.launchpad,
        encodeFunctionData({ abi: giwaToolsAbi, functionName: 'sell', args: [token, amount, VENUE_MIN] }),
      );
    case 'gamalaunchpad':
      return call(
        venue.launchpad,
        encodeFunctionData({ abi: gamaLaunchpadAbi, functionName: 'sell', args: [token, amount, VENUE_MIN] }),
      );
    case 'ammora-curve':
      return call(
        venue.adapter,
        encodeFunctionData({ abi: ammoraAdapterAbi, functionName: 'sell', args: [router, amount, VENUE_MIN, venue.curve] }),
      );
    case 'ammora-pool':
      return call(
        venue.router,
        encodeFunctionData({
          abi: ammoraRouterAbi,
          functionName: 'swapPoolExactInForNative',
          args: [venue.pool, token, amount, VENUE_MIN, router, deadline, zeroAddress],
        }),
      );
    case 'giwater':
      return call(
        venue.adapter,
        encodeFunctionData({ abi: infinityAdapterAbi, functionName: 'sell', args: [router, amount, VENUE_MIN, venue.key] }),
      );
    case 'gamawin':
      return call(venue.router, gamaWinTrade(token, zeroAddress, token, amount, deadline));
    case 'custos':
      return call(
        venue.launchpad,
        encodeFunctionData({ abi: custosLaunchpadAbi, functionName: 'sell', args: [BigInt(venue.id), amount, VENUE_MIN, deadline] }),
      );
    case 'vorda':
      return call(
        venue.launchpad,
        encodeFunctionData({ abi: vordaLaunchpadAbi, functionName: 'sell', args: [token, amount, VENUE_MIN, zeroAddress] }),
      );
    case 'soom':
      return call(
        venue.router,
        // Soom pulls the tokens from the router, its caller, and pays the router.
        encodeFunctionData({ abi: soomRouterAbi, functionName: 'sell', args: [token, amount, VENUE_MIN, router, deadline] }),
      );
    case 'notus':
    case 'gm-curve':
    case 'gdf-curve':
      throw new Error(`${venue.kind} is traded directly, not through the router.`);
    default: {
      const never: never = venue;
      throw new Error(`Unknown venue: ${JSON.stringify(never)}`);
    }
  }
}

/**
 * A Gama.win trade between ETH (the zero address) and a token, in one launch
 * hop. The request names no recipient: the router pays whoever called it.
 */
function gamaWinTrade(input: Address, output: Address, token: Address, amount: bigint, deadline: bigint): Hex {
  const noPool = { currency0: zeroAddress, currency1: zeroAddress, fee: 0, tickSpacing: 0, hooks: zeroAddress };
  return encodeFunctionData({
    abi: gamaWinRouterAbi,
    functionName: 'trade',
    args: [
      {
        input,
        output,
        amount,
        // Gama.win refuses a route whose floor is zero.
        minimum: VENUE_MIN,
        deadline: Number(deadline),
        hops: [{ launch: token, pool: noPool, manager: zeroAddress }],
      },
    ],
  });
}

export interface BuyStepsArgs {
  network: LaunchpadNetwork;
  market: LaunchMarket;
  symbol: string;
  account: Address;
  ethIn: bigint;
  minTokensOut: bigint;
  feeBps: number;
  deadline: bigint;
}

/** The batch for a buy: through the router, or direct with the fee beside it. */
export function buySteps(args: BuyStepsArgs): PlanStep[] {
  const { network, market, symbol, account, ethIn, minTokensOut, feeBps, deadline } = args;
  const { fee, net } = splitFee(ethIn, feeBps);
  const token = market.token;

  if (!isDirectVenue(market.venue)) {
    const { venue, curveFactory, data } = venueBuyCall(network, market, { account, net, deadline });
    return [
      {
        label: `Buy ${symbol} with ${formatEther(ethIn)} ETH, ${formatEther(fee)} ETH of it the platform fee`,
        to: network.router,
        value: ethIn,
        data: encodeFunctionData({
          abi: leviosaLaunchRouterAbi,
          functionName: 'buy',
          args: [{ venue, curveFactory, token, minTokensOut, maxFeeBps: feeBps, deadline, data }],
        }),
      },
    ];
  }

  return [
    ...(fee > 0n
      ? [
          {
            label: `Pay the ${formatEther(fee)} ETH platform fee`,
            to: network.router,
            value: fee,
            data: encodeFunctionData({ abi: leviosaLaunchRouterAbi, functionName: 'payFee', args: [token] }),
          },
        ]
      : []),
    { label: `Buy ${symbol} with ${formatEther(net)} ETH`, ...directBuy(market.venue, token, net, minTokensOut) },
  ];
}

function directBuy(venue: LaunchVenue, token: Address, net: bigint, minTokensOut: bigint) {
  switch (venue.kind) {
    case 'notus':
      return {
        to: venue.launchpad,
        value: net,
        data: encodeFunctionData({ abi: notusAbi, functionName: 'buy', args: [token, minTokensOut] }),
      };
    case 'gm-curve':
      return {
        to: venue.pump,
        value: net,
        data: encodeFunctionData({ abi: giwaPumpAbi, functionName: 'buy', args: [token, minTokensOut] }),
      };
    case 'gdf-curve':
      return {
        to: venue.launchpad,
        value: net,
        data: encodeFunctionData({ abi: giwadotfunAbi, functionName: 'buyTokens', args: [token, minTokensOut] }),
      };
    default:
      throw new Error(`${venue.kind} goes through the router.`);
  }
}

export interface SellStepsArgs {
  network: LaunchpadNetwork;
  market: LaunchMarket;
  symbol: string;
  decimals: number;
  amount: bigint;
  minEthOut: bigint;
  feeBps: number;
  /** The fee on a direct sale, which cannot read its own proceeds. */
  feeWei: bigint;
  deadline: bigint;
}

/** The batch for a sale: an exact approval when one is needed, then the sale. */
export function sellSteps(args: SellStepsArgs): PlanStep[] {
  const { network, market, symbol, decimals, amount, minEthOut, feeBps, feeWei, deadline } = args;
  const token = market.token;
  const shown = `${formatUnits(amount, decimals)} ${symbol}`;

  const spender = sellSpender(network, market.venue);
  const steps: PlanStep[] = spender
    ? [
        {
          label: `Approve ${shown}`,
          to: token,
          value: 0n,
          data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [spender, amount] }),
        },
      ]
    : [];

  if (!isDirectVenue(market.venue)) {
    const { venue, curveFactory, data } = venueSellCall(network, market, { amount, deadline });
    steps.push({
      label: `Sell ${shown}`,
      to: network.router,
      value: 0n,
      data: encodeFunctionData({
        abi: leviosaLaunchRouterAbi,
        functionName: 'sell',
        args: [{ venue, curveFactory, token, amount, minEthOut, maxFeeBps: feeBps, deadline, data }],
      }),
    });
    return steps;
  }

  steps.push({ label: `Sell ${shown}`, ...directSell(market.venue, token, amount, minEthOut) });
  if (feeWei > 0n) {
    // Last in the batch, so the proceeds are there to pay it.
    steps.push({
      label: `Pay the ${formatEther(feeWei)} ETH platform fee`,
      to: network.router,
      value: feeWei,
      data: encodeFunctionData({ abi: leviosaLaunchRouterAbi, functionName: 'payFee', args: [token] }),
    });
  }
  return steps;
}

function directSell(venue: LaunchVenue, token: Address, amount: bigint, minEthOut: bigint) {
  switch (venue.kind) {
    case 'notus':
      return {
        to: venue.launchpad,
        value: 0n,
        data: encodeFunctionData({ abi: notusAbi, functionName: 'sell', args: [token, amount, minEthOut] }),
      };
    case 'gm-curve':
      return {
        to: venue.pump,
        value: 0n,
        data: encodeFunctionData({ abi: giwaPumpAbi, functionName: 'sell', args: [token, amount, minEthOut] }),
      };
    case 'gdf-curve':
      return {
        to: venue.launchpad,
        value: 0n,
        data: encodeFunctionData({ abi: giwadotfunAbi, functionName: 'sellTokens', args: [token, amount, minEthOut] }),
      };
    default:
      throw new Error(`${venue.kind} goes through the router.`);
  }
}
