import { decodeEventLog, getAddress, getContractAddress, toEventSelector, zeroAddress, type Abi, type Address, type Hex } from 'viem';
import {
  ammoraCurveAbi,
  ammoraFactoryAbi,
  custosLaunchpadAbi,
  floor1FactoryAbi,
  floor1MarketAbi,
  gamaCurveAbi,
  gamaFactoryAbi,
  gamaHookAbi,
  gamaLaunchpadAbi,
  gamaWinFactoryAbi,
  gamaWinRouterAbi,
  gasokLaunchpadAbi,
  giwaPumpAbi,
  giwaPumpPoolAbi,
  giwaToolsAbi,
  giwadotfunAbi,
  deusFactoryAbi,
  infinityPoolManagerAbi,
  jakduFactoryAbi,
  joseonCurveAbi,
  joseonRegistryAbi,
  naruFactoryAbi,
  notusAbi,
  soomFactoryAbi,
  soomHookAbi,
  v2FactoryAbi,
  v2PairAbi,
  v3PoolAbi,
  vordaLaunchpadAbi,
} from './abi.js';
import { leviosaLaunchRouterAbi } from '../giwa/abi.js';
import type { LaunchpadId, LaunchpadNetwork } from './networks.js';

/** The fields of an `eth_getLogs` entry this module reads. */
export interface RawLog {
  address: Address;
  topics: readonly Hex[];
  data: Hex;
  blockNumber: bigint;
  transactionHash: Hex;
  logIndex: number;
}

/** A token's launch, as its launchpad announced it. */
export interface LaunchRecord {
  launchpad: LaunchpadId;
  token: Address;
  creator: Address;
  /** Per-token bonding curve, where the launchpad has one. */
  curve: Address | null;
  /** Pool the token trades on from launch, where the launchpad has one. */
  pool: Address | null;
  blockNumber: bigint;
  txHash: Hex;
}

interface LaunchSource {
  launchpad: LaunchpadId;
  addresses: (network: LaunchpadNetwork) => readonly Address[];
  abi: Abi;
  eventName: string;
  /** Pulls the launch's fields out of the decoded event. Null for an event that announces no token of ours. */
  read: (
    args: Record<string, unknown>,
    network: LaunchpadNetwork,
  ) => { token: Address; creator: Address; curve?: Address; pool?: Address } | null;
}

/** Fee tiers of the hookless pools Giwater's app opens, by tick spacing. */
const GIWATER_FEE_OF_SPACING: Readonly<Record<string, number>> = { '1': 67, '10': 335, '60': 2011 };

/**
 * The token of a new Giwater pool, where the wallet can trade it: paired with
 * ETH, no hook, on a tier the market reader looks at. A pool has no creator to name.
 */
function giwaterListing(a: Record<string, unknown>, network: LaunchpadNetwork): { token: Address; creator: Address } | null {
  const currency0 = getAddress(a['currency0'] as Address);
  const currency1 = getAddress(a['currency1'] as Address);
  if (getAddress(a['hooks'] as Address) !== zeroAddress) return null;
  const parameters = BigInt(a['parameters'] as Hex);
  if ((parameters & 0xffffn) !== 0n || GIWATER_FEE_OF_SPACING[(parameters >> 16n).toString()] !== a['fee']) return null;
  const isEth = (currency: Address) => currency === zeroAddress || currency === network.weth;
  if (isEth(currency0) === isEth(currency1)) return null;
  return { token: isEth(currency0) ? currency1 : currency0, creator: zeroAddress };
}

const SOURCES: readonly LaunchSource[] = [
  {
    launchpad: 'gamapad',
    addresses: (n) => [n.gamapad.factory],
    abi: gamaFactoryAbi,
    eventName: 'LaunchCreated',
    read: (a) => ({ token: a['token'] as Address, creator: a['creator'] as Address, curve: a['curve'] as Address }),
  },
  {
    launchpad: 'deuslaunch',
    addresses: (n) => [n.deuslaunch.factory],
    abi: deusFactoryAbi,
    eventName: 'TokenLaunched',
    read: (a) => ({ token: a['token'] as Address, creator: a['deployer'] as Address, pool: a['pool'] as Address }),
  },
  {
    launchpad: 'jakdupump',
    addresses: (n) => n.jakdupump.factories,
    abi: jakduFactoryAbi,
    eventName: 'LaunchCreated',
    read: (a) => ({ token: a['token'] as Address, creator: a['creator'] as Address, pool: a['pool'] as Address }),
  },
  {
    launchpad: 'joseon',
    // The registry names the pair a token will graduate to, which the factory's own event does not.
    addresses: (n) => [n.joseon.registry],
    abi: joseonRegistryAbi,
    eventName: 'LaunchRegistered',
    read: (a) => ({
      token: a['token'] as Address,
      creator: a['creator'] as Address,
      curve: a['bondingCurve'] as Address,
      pool: a['dexPair'] as Address,
    }),
  },
  {
    launchpad: 'floor1',
    addresses: (n) => [n.floor1.factory],
    abi: floor1FactoryAbi,
    eventName: 'Launched',
    read: (a) => ({ token: a['token'] as Address, creator: a['creator'] as Address }),
  },
  {
    launchpad: 'notus',
    addresses: (n) => [n.notus.launchpad],
    abi: notusAbi,
    eventName: 'TokenCreated',
    read: (a) => ({ token: a['token'] as Address, creator: a['creator'] as Address }),
  },
  {
    launchpad: 'gasok',
    addresses: (n) => n.gasok.launchpads,
    abi: gasokLaunchpadAbi,
    eventName: 'TokenCreated',
    read: (a) => ({ token: a['token'] as Address, creator: a['creator'] as Address, pool: a['pool'] as Address }),
  },
  {
    launchpad: 'giwamarkets',
    addresses: (n) => [n.giwamarkets.pump],
    abi: giwaPumpAbi,
    eventName: 'TokenCreated',
    read: (a) => ({ token: a['token'] as Address, creator: a['creator'] as Address }),
  },
  {
    launchpad: 'giwadotfun',
    addresses: (n) => [n.giwadotfun.launchpad],
    abi: giwadotfunAbi,
    eventName: 'TokenCreated',
    read: (a) => ({ token: a['token'] as Address, creator: a['creator'] as Address }),
  },
  {
    launchpad: 'giwatools',
    addresses: (n) => [n.giwatools.launchpad],
    abi: giwaToolsAbi,
    eventName: 'TokenCreated',
    read: (a) => ({ token: a['token'] as Address, creator: a['creator'] as Address }),
  },
  {
    launchpad: 'gamalaunchpad',
    addresses: (n) => n.gamalaunchpad.launchpads,
    abi: gamaLaunchpadAbi,
    eventName: 'TokenCreated',
    // The pair's address is fixed at launch, long before graduation opens it.
    read: (a) => ({ token: a['token'] as Address, creator: a['creator'] as Address, pool: a['pair'] as Address }),
  },
  {
    launchpad: 'naruswap',
    addresses: (n) => [n.naruswap.factory],
    abi: naruFactoryAbi,
    eventName: 'TokenIssued',
    read: (a) => ({ token: a['token'] as Address, creator: a['issuer'] as Address }),
  },
  {
    launchpad: 'ammora',
    addresses: (n) => [n.ammora.factory],
    abi: ammoraFactoryAbi,
    eventName: 'LaunchCreated',
    read: (a) => ({ token: a['token'] as Address, creator: a['creator'] as Address, curve: a['curve'] as Address }),
  },
  {
    launchpad: 'giwater',
    addresses: (n) => [n.giwater.poolManager],
    abi: infinityPoolManagerAbi,
    eventName: 'Initialize',
    read: giwaterListing,
  },
  {
    launchpad: 'custos',
    addresses: (n) => [n.custos.launchpad],
    abi: custosLaunchpadAbi,
    eventName: 'LaunchCreated',
    read: (a) => ({ token: a['token'] as Address, creator: a['creator'] as Address }),
  },
  {
    launchpad: 'gamawin',
    addresses: (n) => [n.gamawin.factory],
    abi: gamaWinFactoryAbi,
    eventName: 'TokenLaunched',
    read: (a) => ({ token: a['token'] as Address, creator: a['creator'] as Address, curve: a['curve'] as Address }),
  },
  {
    launchpad: 'vorda',
    addresses: (n) => [n.vorda.launchpad],
    abi: vordaLaunchpadAbi,
    eventName: 'TokenCreated',
    read: (a) => ({ token: a['token'] as Address, creator: a['creator'] as Address }),
  },
  {
    launchpad: 'soom',
    // A v4 pool has no address of its own: the hook and the pool id stand for it.
    addresses: (n) => [n.soom.factory],
    abi: soomFactoryAbi,
    eventName: 'Launched',
    read: (a) => ({ token: a['token'] as Address, creator: a['creator'] as Address }),
  },
];

/** The pool a token graduates to, for launchpads that only name it at graduation. */
export interface LaunchPool {
  token: Address;
  pool: Address;
}

interface PoolSource {
  addresses: (network: LaunchpadNetwork) => readonly Address[];
  abi: Abi;
  eventName: string;
  read: (args: Record<string, unknown>, network: LaunchpadNetwork) => LaunchPool;
}

const POOL_SOURCES: readonly PoolSource[] = [
  {
    addresses: (n) => [n.giwadotfun.dexFactory],
    abi: v2FactoryAbi,
    eventName: 'PairCreated',
    read: (a, n) => ({
      token: (getAddress(a['token0'] as Address) === n.weth ? a['token1'] : a['token0']) as Address,
      pool: a['pair'] as Address,
    }),
  },
  {
    addresses: (n) => [n.giwamarkets.pump],
    abi: giwaPumpAbi,
    eventName: 'Graduated',
    read: (a) => ({ token: a['token'] as Address, pool: a['pair'] as Address }),
  },
  {
    addresses: (n) => [n.naruswap.factory],
    abi: naruFactoryAbi,
    eventName: 'TokenListed',
    read: (a) => ({ token: a['token'] as Address, pool: a['pair'] as Address }),
  },
  {
    addresses: (n) => [n.vorda.launchpad],
    abi: vordaLaunchpadAbi,
    eventName: 'Migrated',
    read: (a) => ({ token: a['token'] as Address, pool: a['pair'] as Address }),
  },
];

function eventSelector(abi: Abi, eventName: string): Hex {
  const item = abi.find((entry) => entry.type === 'event' && entry.name === eventName);
  if (!item || item.type !== 'event') throw new Error(`No ${eventName} event in this ABI.`);
  return toEventSelector(item);
}

function decodeAs(abi: Abi, log: RawLog): Record<string, unknown> | null {
  try {
    const { args } = decodeEventLog({ abi, topics: log.topics as [Hex, ...Hex[]], data: log.data });
    return args as unknown as Record<string, unknown>;
  } catch {
    // Same selector, wrong layout: someone else's event.
    return null;
  }
}

/**
 * What to ask `eth_getLogs` for to see every launch and graduation.
 *
 * @param skip Launchpads to leave out, for a walk over the whole chain history.
 */
export function launchLogFilter(
  network: LaunchpadNetwork,
  skip: readonly LaunchpadId[] = [],
): { addresses: Address[]; topics: Hex[] } {
  const sources = [...SOURCES.filter((source) => !skip.includes(source.launchpad)), ...POOL_SOURCES];
  return {
    addresses: sources.flatMap((source) => source.addresses(network)),
    topics: [...new Set(sources.map((source) => eventSelector(source.abi, source.eventName)))],
  };
}

/** The launch contracts of one launchpad, and the event that announces a token. */
export function launchSourceOf(network: LaunchpadNetwork, launchpad: LaunchpadId): { addresses: Address[]; topic: Hex } {
  const source = SOURCES.find((candidate) => candidate.launchpad === launchpad)!;
  return { addresses: [...source.addresses(network)], topic: eventSelector(source.abi, source.eventName) };
}

/**
 * Decodes a launch log, or returns null for anything else.
 *
 * Keyed on the emitting address as well as the event: anyone can emit a
 * `TokenCreated`, so a log from an unknown contract says nothing.
 */
export function decodeLaunchLog(network: LaunchpadNetwork, log: RawLog): LaunchRecord | null {
  const emitter = getAddress(log.address);
  for (const source of SOURCES) {
    if (!source.addresses(network).some((address) => getAddress(address) === emitter)) continue;
    if (log.topics[0] !== eventSelector(source.abi, source.eventName)) continue;
    const args = decodeAs(source.abi, log);
    if (!args) return null;
    const fields = source.read(args, network);
    if (!fields) return null;
    return {
      launchpad: source.launchpad,
      token: getAddress(fields.token),
      creator: getAddress(fields.creator),
      curve: fields.curve ? getAddress(fields.curve) : null,
      pool: fields.pool ? getAddress(fields.pool) : null,
      blockNumber: log.blockNumber,
      txHash: log.transactionHash,
    };
  }
  return null;
}

/** Decodes a graduation log, or returns null for anything else. */
export function decodePoolLog(network: LaunchpadNetwork, log: RawLog): LaunchPool | null {
  const emitter = getAddress(log.address);
  for (const source of POOL_SOURCES) {
    if (!source.addresses(network).some((address) => getAddress(address) === emitter)) continue;
    if (log.topics[0] !== eventSelector(source.abi, source.eventName)) continue;
    const args = decodeAs(source.abi, log);
    if (!args) return null;
    const { token, pool } = source.read(args, network);
    return { token: getAddress(token), pool: getAddress(pool) };
  }
  return null;
}

/** One trade on a launch token, normalised across launchpads. */
export interface LaunchTrade {
  token: Address;
  trader: Address;
  isBuy: boolean;
  ethWei: bigint;
  tokenAmount: bigint;
  blockNumber: bigint;
  txHash: Hex;
  logIndex: number;
}

/** Resolves per-token contracts to their token, from the launch index. */
export interface VenueLookup {
  tokenOfCurve(curve: Address): Address | null;
  tokenOfPool(pool: Address): Address | null;
  launchpadOf(token: Address): LaunchpadId | null;
}

const TOPIC = {
  curveTrade: eventSelector(gamaCurveAbi, 'CurveTrade'),
  dexTrade: eventSelector(gamaHookAbi, 'DexTrade'),
  joseonBought: eventSelector(joseonCurveAbi, 'TokenBought'),
  joseonSold: eventSelector(joseonCurveAbi, 'TokenSold'),
  floor1Trade: eventSelector(floor1MarketAbi, 'Trade'),
  notusBought: eventSelector(notusAbi, 'Bought'),
  notusSold: eventSelector(notusAbi, 'Sold'),
  pumpTrade: eventSelector(giwaPumpAbi, 'Trade'),
  gdfBought: eventSelector(giwadotfunAbi, 'TokenBought'),
  gdfSold: eventSelector(giwadotfunAbi, 'TokenSold'),
  toolsBought: eventSelector(giwaToolsAbi, 'TokensBought'),
  toolsSold: eventSelector(giwaToolsAbi, 'TokensSold'),
  v3Swap: eventSelector(v3PoolAbi, 'Swap'),
  v2Swap: eventSelector(v2PairAbi, 'Swap'),
  pumpPoolSwap: eventSelector(giwaPumpPoolAbi, 'Swap'),
  ammoraSwap: eventSelector(ammoraCurveAbi, 'Swap'),
  gamaWinSwap: eventSelector(gamaWinRouterAbi, 'SwapExecuted'),
  custosBought: eventSelector(custosLaunchpadAbi, 'TokensPurchased'),
  custosSold: eventSelector(custosLaunchpadAbi, 'TokensSold'),
  soomSwap: eventSelector(soomHookAbi, 'Swap'),
} as const;

/**
 * Event selectors for every trade the index tracks.
 *
 * Curves and pools are per-token, so these are queried without an address.
 * Anyone can emit these events, which is why {@link decodeTradeLog} checks the
 * emitter against the launch index.
 */
export const TRADE_TOPICS: readonly Hex[] = Object.values(TOPIC);

/** Decodes a trade log, or returns null for one from an unknown contract. */
export function decodeTradeLog(network: LaunchpadNetwork, log: RawLog, venues: VenueLookup): LaunchTrade | null {
  const emitter = getAddress(log.address);
  const meta = { blockNumber: log.blockNumber, txHash: log.transactionHash, logIndex: log.logIndex };
  const from = (address: Address) => emitter === getAddress(address);

  switch (log.topics[0]) {
    case TOPIC.curveTrade: {
      const args = decodeAs(gamaCurveAbi, log);
      if (!args) return null;
      const token = getAddress(args['token'] as Address);
      if (venues.tokenOfCurve(emitter) !== token) return null;
      return {
        token,
        trader: getAddress(args['trader'] as Address),
        isBuy: args['isBuy'] as boolean,
        ethWei: args['grossEthWei'] as bigint,
        tokenAmount: args['tokenAmount'] as bigint,
        ...meta,
      };
    }
    case TOPIC.dexTrade: {
      if (!from(network.gamapad.hook)) return null;
      const args = decodeAs(gamaHookAbi, log);
      if (!args) return null;
      return {
        token: getAddress(args['token'] as Address),
        trader: getAddress(args['trader'] as Address),
        isBuy: args['isBuy'] as boolean,
        ethWei: args['grossEthWei'] as bigint,
        tokenAmount: args['tokenAmount'] as bigint,
        ...meta,
      };
    }
    case TOPIC.joseonBought:
    case TOPIC.joseonSold: {
      const token = venues.tokenOfCurve(emitter);
      const args = token ? decodeAs(joseonCurveAbi, log) : null;
      if (!token || !args) return null;
      const isBuy = log.topics[0] === TOPIC.joseonBought;
      return {
        token,
        trader: getAddress((isBuy ? args['buyer'] : args['seller']) as Address),
        isBuy,
        ethWei: (isBuy ? args['ethUsed'] : args['grossEthOut']) as bigint,
        tokenAmount: (isBuy ? args['tokenOut'] : args['tokenIn']) as bigint,
        ...meta,
      };
    }
    case TOPIC.floor1Trade: {
      if (!from(network.floor1.market)) return null;
      const args = decodeAs(floor1MarketAbi, log);
      if (!args) return null;
      return {
        token: getAddress(args['token'] as Address),
        trader: getAddress(args['trader'] as Address),
        isBuy: args['isBuy'] as boolean,
        ethWei: args['quoteAmount'] as bigint,
        tokenAmount: args['tokenAmount'] as bigint,
        ...meta,
      };
    }
    case TOPIC.notusBought:
    case TOPIC.notusSold: {
      if (!from(network.notus.launchpad)) return null;
      const args = decodeAs(notusAbi, log);
      if (!args) return null;
      const isBuy = log.topics[0] === TOPIC.notusBought;
      return {
        token: getAddress(args['token'] as Address),
        trader: getAddress((isBuy ? args['buyer'] : args['seller']) as Address),
        isBuy,
        ethWei: (isBuy ? args['ethIn'] : args['ethOut']) as bigint,
        tokenAmount: (isBuy ? args['tokensOut'] : args['tokensIn']) as bigint,
        ...meta,
      };
    }
    // GamaLaunchpad's and Vorda's Trade have the same signature, so one topic covers all three.
    // Vorda's buy reports the ETH that reached its curve, after its fee; its sale, before it.
    case TOPIC.pumpTrade: {
      if (!from(network.giwamarkets.pump) && !network.gamalaunchpad.launchpads.some(from) && !from(network.vorda.launchpad)) {
        return null;
      }
      const args = decodeAs(giwaPumpAbi, log);
      if (!args) return null;
      return {
        token: getAddress(args['token'] as Address),
        trader: getAddress(args['trader'] as Address),
        isBuy: args['isBuy'] as boolean,
        ethWei: args['ethAmount'] as bigint,
        tokenAmount: args['tokenAmount'] as bigint,
        ...meta,
      };
    }
    case TOPIC.gdfBought:
    case TOPIC.gdfSold: {
      if (!from(network.giwadotfun.launchpad)) return null;
      const args = decodeAs(giwadotfunAbi, log);
      if (!args) return null;
      const isBuy = log.topics[0] === TOPIC.gdfBought;
      return {
        token: getAddress(args['token'] as Address),
        trader: getAddress((isBuy ? args['buyer'] : args['seller']) as Address),
        isBuy,
        ethWei: (isBuy ? args['nativeIn'] : args['nativeOut']) as bigint,
        tokenAmount: (isBuy ? args['tokOut'] : args['tokensIn']) as bigint,
        ...meta,
      };
    }
    case TOPIC.toolsBought:
    case TOPIC.toolsSold: {
      if (!from(network.giwatools.launchpad)) return null;
      const args = decodeAs(giwaToolsAbi, log);
      if (!args) return null;
      const isBuy = log.topics[0] === TOPIC.toolsBought;
      return {
        token: getAddress(args['token'] as Address),
        trader: getAddress((isBuy ? args['buyer'] : args['seller']) as Address),
        isBuy,
        ethWei: (isBuy ? args['ethIn'] : args['ethOut']) as bigint,
        tokenAmount: (isBuy ? args['tokensOut'] : args['tokensIn']) as bigint,
        ...meta,
      };
    }
    case TOPIC.v3Swap: {
      const token = venues.tokenOfPool(emitter);
      const args = token ? decodeAs(v3PoolAbi, log) : null;
      if (!token || !args) return null;
      // Pools sort their tokens by address, so WETH's side follows from the pair.
      const wethIsToken0 = BigInt(network.weth) < BigInt(token);
      const wethDelta = (wethIsToken0 ? args['amount0'] : args['amount1']) as bigint;
      const tokenDelta = (wethIsToken0 ? args['amount1'] : args['amount0']) as bigint;
      return {
        token,
        trader: getAddress(args['recipient'] as Address),
        // WETH flowing into the pool means someone bought the token.
        isBuy: wethDelta > 0n,
        ethWei: wethDelta < 0n ? -wethDelta : wethDelta,
        tokenAmount: tokenDelta < 0n ? -tokenDelta : tokenDelta,
        ...meta,
      };
    }
    case TOPIC.v2Swap: {
      const token = venues.tokenOfPool(emitter);
      const args = token ? decodeAs(v2PairAbi, log) : null;
      if (!token || !args) return null;
      // Joseon pairs its tokens with its own WETH, and pairs sort by address.
      const weth = venues.launchpadOf(token) === 'joseon' ? network.joseon.weth : network.weth;
      const wethIsToken0 = BigInt(weth) < BigInt(token);
      const wethIn = (wethIsToken0 ? args['amount0In'] : args['amount1In']) as bigint;
      const wethOut = (wethIsToken0 ? args['amount0Out'] : args['amount1Out']) as bigint;
      const tokenIn = (wethIsToken0 ? args['amount1In'] : args['amount0In']) as bigint;
      const tokenOut = (wethIsToken0 ? args['amount1Out'] : args['amount0Out']) as bigint;
      const isBuy = wethIn > 0n;
      return {
        token,
        trader: getAddress(args['to'] as Address),
        isBuy,
        ethWei: isBuy ? wethIn : wethOut,
        tokenAmount: isBuy ? tokenOut : tokenIn,
        ...meta,
      };
    }
    case TOPIC.pumpPoolSwap: {
      const token = venues.tokenOfPool(emitter);
      const args = token ? decodeAs(giwaPumpPoolAbi, log) : null;
      if (!token || !args) return null;
      const isBuy = args['ethIn'] as boolean;
      const amountIn = args['amountIn'] as bigint;
      const amountOut = args['amountOut'] as bigint;
      return {
        token,
        trader: getAddress(args['sender'] as Address),
        isBuy,
        ethWei: isBuy ? amountIn : amountOut,
        tokenAmount: isBuy ? amountOut : amountIn,
        ...meta,
      };
    }
    case TOPIC.ammoraSwap: {
      const token = venues.tokenOfCurve(emitter);
      const args = token ? decodeAs(ammoraCurveAbi, log) : null;
      if (!token || !args) return null;
      // The curve is priced in WETH, and selling the launch token is "base for quote".
      const isBuy = !(args['baseForQuote'] as boolean);
      const amountIn = args['amountIn'] as bigint;
      const amountOut = args['amountOut'] as bigint;
      return {
        token,
        trader: getAddress(args['trader'] as Address),
        isBuy,
        ethWei: isBuy ? amountIn : amountOut,
        tokenAmount: isBuy ? amountOut : amountIn,
        ...meta,
      };
    }
    case TOPIC.gamaWinSwap: {
      if (!from(network.gamawin.tradeRouter)) return null;
      const args = decodeAs(gamaWinRouterAbi, log);
      if (!args) return null;
      // ETH is the zero address. A route through another asset prices nothing in ETH, so it is not a trade here.
      const input = getAddress(args['input'] as Address);
      const output = getAddress(args['output'] as Address);
      const isBuy = input === zeroAddress;
      const token = isBuy ? output : input;
      if ((!isBuy && output !== zeroAddress) || venues.launchpadOf(token) !== 'gamawin') return null;
      const spent = args['spent'] as bigint;
      const received = args['received'] as bigint;
      return {
        token,
        trader: getAddress(args['owner'] as Address),
        isBuy,
        ethWei: isBuy ? spent : received,
        tokenAmount: isBuy ? received : spent,
        ...meta,
      };
    }
    case TOPIC.custosBought:
    case TOPIC.custosSold: {
      if (!from(network.custos.launchpad)) return null;
      const args = decodeAs(custosLaunchpadAbi, log);
      if (!args) return null;
      // A launch's token is the launchpad's own creation at the launch id.
      const token = getContractAddress({ from: network.custos.launchpad, nonce: args['launchId'] as bigint });
      if (venues.launchpadOf(token) !== 'custos') return null;
      const isBuy = log.topics[0] === TOPIC.custosBought;
      return {
        token,
        trader: getAddress((isBuy ? args['buyer'] : args['seller']) as Address),
        isBuy,
        ethWei: (isBuy ? args['quoteIn'] : args['quoteOut']) as bigint,
        tokenAmount: (isBuy ? args['tokensOut'] : args['tokensIn']) as bigint,
        ...meta,
      };
    }
    // Soom's one hook reports every pool's trades. A buy's ETH includes the fee, a sale's is after it.
    case TOPIC.soomSwap: {
      if (!from(network.soom.hook)) return null;
      const args = decodeAs(soomHookAbi, log);
      if (!args) return null;
      const token = getAddress(args['token'] as Address);
      if (venues.launchpadOf(token) !== 'soom') return null;
      return {
        token,
        trader: getAddress(args['trader'] as Address),
        isBuy: args['isBuy'] as boolean,
        ethWei: args['ethAmount'] as bigint,
        tokenAmount: args['tokenAmount'] as bigint,
        ...meta,
      };
    }
    default:
      return null;
  }
}

// --- trades made through a router --------------------------------------------

const TRANSFER_TOPIC = toEventSelector('Transfer(address,address,uint256)');
const ROUTER_BOUGHT = eventSelector(leviosaLaunchRouterAbi, 'Bought');
const ROUTER_SOLD = eventSelector(leviosaLaunchRouterAbi, 'Sold');
/** A token passes through the Leviosa router and a DEX router at most, with room to spare. */
const MAX_ROUTER_HOPS = 4;

/**
 * Contracts that trade for someone else: each launchpad's DEX router, the
 * GamaLaunchpads that swap their graduated tokens against the pair, and the
 * Leviosa router. A pool or a curve names whoever called it or whoever it paid,
 * so a trade made through one of these carries the router's address, not the
 * account's.
 */
export function tradeRouters(network: LaunchpadNetwork): Address[] {
  return [
    ...network.gamalaunchpad.poolLaunchpads,
    network.router,
    network.gamapad.dexRouter,
    network.deuslaunch.dexRouter,
    network.jakdupump.dexRouter,
    network.joseon.dexRouter,
    network.gasok.dexRouter,
    network.giwadotfun.dexRouter,
    network.gamalaunchpad.dexRouter,
    network.naruswap.dexRouter,
    network.ammora.dexRouter,
    network.ammora.mainRouter,
    network.ammora.adapter,
    network.giwater.adapter,
    network.vorda.dexRouter,
  ].map((router) => getAddress(router));
}

/**
 * What to ask `eth_getLogs` for to see whose trades these tokens' router trades
 * were: the tokens' own transfers, and what the Leviosa router says of its trades.
 */
export function traderEvidenceFilter(network: LaunchpadNetwork, tokens: readonly Address[]): { addresses: Address[]; topics: Hex[] } {
  return { addresses: [...tokens, network.router], topics: [TRANSFER_TOPIC, ROUTER_BOUGHT, ROUTER_SOLD] };
}

const sameAddress = (a: Address, b: Address) => a.toLowerCase() === b.toLowerCase();
const topicAddress = (topic: Hex | undefined): Address | null => (topic && topic.length === 66 ? getAddress(`0x${topic.slice(26)}`) : null);

/** The one account these candidates name, preferring those that moved exactly the traded amount. Null when they disagree. */
function onlyParty(candidates: readonly { party: Address; amount: bigint }[], amount: bigint): Address | null {
  const exact = candidates.filter((candidate) => candidate.amount === amount);
  const parties = new Set((exact.length > 0 ? exact : candidates).map((candidate) => candidate.party));
  return parties.size === 1 ? [...parties][0]! : null;
}

/**
 * The account behind a trade that names a router as its trader, read from the
 * other logs of the same transaction. Null when they do not settle it.
 *
 * The Leviosa router names its caller in `Bought` and `Sold`. Failing that, the
 * token's own transfers show it: a sale's tokens are followed back from the
 * venue, and a buy's forward, through any router on the way, to the first
 * address that is not one. The transaction's sender is not asked: a delegated
 * wallet's batch can be sent by someone else.
 *
 * @param log The trade's own log, which names the venue.
 * @param evidence Logs of the same transaction matching {@link traderEvidenceFilter}.
 */
export function traderBehindRouter(network: LaunchpadNetwork, log: RawLog, trade: LaunchTrade, evidence: readonly RawLog[]): Address | null {
  const routers = tradeRouters(network);
  const isRouter = (address: Address) => routers.some((router) => sameAddress(router, address));
  const sameTx = evidence.filter((entry) => entry.transactionHash === log.transactionHash);

  const named = sameTx.flatMap((entry) => {
    if (!sameAddress(entry.address, network.router) || entry.topics[0] !== (trade.isBuy ? ROUTER_BOUGHT : ROUTER_SOLD)) return [];
    const args = decodeAs(leviosaLaunchRouterAbi, entry);
    if (!args || !sameAddress(args['token'] as Address, trade.token)) return [];
    return [{ party: getAddress(args['account'] as Address), amount: (trade.isBuy ? args['tokensOut'] : args['tokensIn']) as bigint }];
  });
  if (named.length > 0) return onlyParty(named, trade.tokenAmount);

  const moves = sameTx.flatMap((entry) => {
    if (entry.topics[0] !== TRANSFER_TOPIC || !sameAddress(entry.address, trade.token)) return [];
    const from = topicAddress(entry.topics[1]);
    const to = topicAddress(entry.topics[2]);
    // An NFT's Transfer shares the selector and keeps its id in a fourth topic.
    if (!from || !to || entry.topics.length !== 3 || entry.data.length !== 66) return [];
    return [{ from, to, amount: BigInt(entry.data) }];
  });
  /** Who handed `holder` the tokens of a sale, or whom `holder` handed a buy's tokens to. */
  const across = (holder: Address) =>
    moves.flatMap((move) =>
      sameAddress(trade.isBuy ? move.from : move.to, holder) ? [{ party: trade.isBuy ? move.to : move.from, amount: move.amount }] : [],
    );

  // The Gamapad and Soom hooks report the trade, and their v4 pool managers hold the tokens.
  const venue = sameAddress(log.address, network.gamapad.hook)
    ? network.gamapad.poolManager
    : sameAddress(log.address, network.soom.hook)
      ? network.soom.poolManager
      : log.address;
  // A router that held the tokens shows the way itself. A DEX router often never
  // touches them, and then the venue does.
  const first = [trade.trader, venue].map(across).find((candidates) => candidates.length > 0);
  if (!first) return null;

  let party = onlyParty(first, trade.tokenAmount);
  for (let hop = 0; party && isRouter(party); hop++) {
    if (hop === MAX_ROUTER_HOPS) return null;
    party = onlyParty(across(party), trade.tokenAmount);
  }
  // Tokens minted or burned in the trade name nobody.
  return party && BigInt(party) !== 0n && !sameAddress(party, venue) ? party : null;
}
