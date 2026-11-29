import {
  BaseError,
  ContractFunctionRevertedError,
  concat,
  encodeAbiParameters,
  getContractAddress,
  erc20Abi,
  formatEther,
  getAddress,
  keccak256,
  pad,
  toHex,
  zeroAddress,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem';
import {
  ammoraCurveAbi,
  ammoraFactoryAbi,
  ammoraPoolAbi,
  custosLaunchpadAbi,
  deusFactoryAbi,
  deusTokenAbi,
  floor1MarketAbi,
  gamaCurveAbi,
  gamaFactoryAbi,
  gamaFeePolicyAbi,
  gamaHookAbi,
  gamaLaunchTokenAbi,
  gamaLaunchpadAbi,
  gamaWinFactoryAbi,
  gamaWinPoolManagerAbi,
  giwaPumpAbi,
  giwaPumpPoolAbi,
  giwaToolsAbi,
  giwadotfunAbi,
  infinityPoolManagerAbi,
  joseonCurveAbi,
  joseonRegistryAbi,
  naruFactoryAbi,
  notusAbi,
  poolManagerAbi,
  soomFactoryAbi,
  soomHookAbi,
  soomWalletCapAbi,
  v2FactoryAbi,
  v3FactoryAbi,
  v3PoolAbi,
  vordaLaunchpadAbi,
} from './abi.js';
import { LAUNCHPAD_NAMES, type LaunchpadId, type LaunchpadNetwork } from './networks.js';

const WAD = 10n ** 18n;
const Q192 = 2n ** 192n;
/** Small enough to read a spot price off a curve without moving it. */
const PROBE_WEI = 10n ** 14n;
/** Uniswap V3 fee tier every launchpad here uses: 1%. */
const ONE_PERCENT_TIER = 10_000;
/** `PoolManager.pools` storage slot, for reading a v4 pool's slot0 with `extsload`. */
const V4_POOLS_SLOT = 6n;
/** `curve(token).status` while a Floor1 market trades. */
const FLOOR1_ACTIVE = 1;
/** Uniswap V2's swap fee, which the V2 forks here keep. */
const V2_FEE_BPS = 30;
/** Below this a V2 pair holds what `removeLiquidity` could not take: no market at all. */
const DRAINED_POOL_WEI = 10n ** 12n;
/** `status()` of an Ammora curve while it trades, and once it has moved to a pool. */
const AMMORA_TRADING = 1;
const AMMORA_MIGRATED = 3;
/** Fee and tick spacing of the hookless pools Giwater's own app opens. Fees are in hundredths of a bip. */
const GIWATER_TIERS = [
  { fee: 67, tickSpacing: 1 },
  { fee: 335, tickSpacing: 10 },
  { fee: 2011, tickSpacing: 60 },
] as const;
/** `launch(token).phase` of a Gama.win token on its curve, and once its pool is open. Those between are graduation steps. */
const GAMAWIN_CURVE = 1;
const GAMAWIN_POOL = 5;
/** What a Vorda curve sells before it graduates: a constant in its source. */
const VORDA_CURVE_SUPPLY = 800_000_000n * WAD;

export type LaunchPhase = 'curve' | 'graduating' | 'pool' | 'closed';

/** Where a trade goes right now, with what its calldata needs. */
export type LaunchVenue =
  | { kind: 'gama-curve'; curve: Address; maxTotalFeeBps: number }
  | { kind: 'gama-pool'; router: Address; maxTotalFeeBps: number; dexProtocolFee: number }
  | { kind: 'v3-router02'; router: Address; fee: number }
  | { kind: 'v3-router'; router: Address; fee: number }
  | { kind: 'v2-router'; router: Address; weth: Address }
  /** A V2 router, for tokens taxed in transfer: a plain sale would fail the pair's K check. */
  | { kind: 'v2-router-fot'; router: Address; weth: Address }
  | { kind: 'joseon-curve'; curve: Address }
  | { kind: 'floor1'; market: Address }
  | { kind: 'notus'; launchpad: Address }
  | { kind: 'gm-curve'; pump: Address }
  | { kind: 'gm-pool'; pool: Address; pump: Address }
  | { kind: 'gdf-curve'; launchpad: Address }
  | { kind: 'giwatools'; launchpad: Address }
  | { kind: 'gamalaunchpad'; launchpad: Address }
  | { kind: 'ammora-curve'; adapter: Address; curve: Address }
  | { kind: 'ammora-pool'; router: Address; pool: Address }
  | { kind: 'giwater'; adapter: Address; key: InfinityPoolKey }
  /** One launch hop: Gama.win's router finds the curve or the graduated pool itself. */
  | { kind: 'gamawin'; router: Address }
  /** A Custos curve, by its launch id in the one launchpad. */
  | { kind: 'custos'; launchpad: Address; id: number }
  /** A Vorda curve, in the one launchpad. A graduated token trades on its V2 router instead. */
  | { kind: 'vorda'; launchpad: Address }
  /** A Soom token's v4 pool, through Soom's own router, which finds the pool from the token. */
  | { kind: 'soom'; router: Address };

/** A PancakeSwap Infinity pool. Native ETH is the zero address, always `currency0`. */
export interface InfinityPoolKey {
  currency0: Address;
  currency1: Address;
  hooks: Address;
  poolManager: Address;
  fee: number;
  /** The tick spacing, shifted above the hook bitmap. */
  parameters: Hex;
}

/** A token's market as it stands, read from the chain. */
export interface LaunchMarket {
  launchpad: LaunchpadId;
  token: Address;
  phase: LaunchPhase;
  /** Share of the way to graduation, 0–1. Null where the launchpad has none. */
  progress: number | null;
  /** Wei per whole token. Null where no view prices it; a simulated quote still can. */
  priceWei: bigint | null;
  /** ETH behind the market: the curve's reserve or the pool's WETH. */
  liquidityWei: bigint | null;
  /** The launchpad's own fee per trade, on top of the platform fee. */
  venueFeeBps: number | null;
  buyable: boolean;
  sellable: boolean;
  venue: LaunchVenue;
  /** Current conditions, in plain words, for the user and the analyst. */
  notes: string[];
}

export interface LaunchTokenInfo {
  address: Address;
  name: string;
  symbol: string;
  decimals: number;
  totalSupply: bigint;
}

export class NotOnLaunchpadError extends Error {
  constructor(launchpad: LaunchpadId, token: Address) {
    super(`${token} is not a ${LAUNCHPAD_NAMES[launchpad]} token.`);
    this.name = 'NotOnLaunchpadError';
  }
}

/** Venues that lock tokens to the curve, so a wallet must call them itself. */
export function isDirectVenue(venue: LaunchVenue): boolean {
  return venue.kind === 'notus' || venue.kind === 'gm-curve' || venue.kind === 'gdf-curve';
}

/** The factory that vouches for a per-token venue, or zero for a fixed one. */
export function venueFactory(network: LaunchpadNetwork, venue: LaunchVenue): Address {
  switch (venue.kind) {
    case 'gama-curve':
      return network.gamapad.factory;
    case 'joseon-curve':
      return network.joseon.factory;
    case 'gm-pool':
      return network.giwamarkets.pump;
    default:
      return zeroAddress;
  }
}

/** Market cap in wei, from a price per whole token. */
export function marketCapWei(priceWei: bigint | null, token: Pick<LaunchTokenInfo, 'decimals' | 'totalSupply'>): bigint | null {
  if (priceWei === null) return null;
  return (priceWei * token.totalSupply) / 10n ** BigInt(token.decimals);
}

export async function readTokenInfo(client: PublicClient, token: Address): Promise<LaunchTokenInfo> {
  const read = <T>(functionName: 'name' | 'symbol' | 'decimals' | 'totalSupply') =>
    client.readContract({ address: token, abi: erc20Abi, functionName }).catch(() => null) as Promise<T | null>;
  const [name, symbol, decimals, totalSupply] = await Promise.all([
    read<string>('name'),
    read<string>('symbol'),
    read<number>('decimals'),
    read<bigint>('totalSupply'),
  ]);
  return {
    address: getAddress(token),
    name: name ?? '',
    symbol: symbol ?? '',
    decimals: decimals ?? 18,
    totalSupply: totalSupply ?? 0n,
  };
}

/**
 * Reads a token's market on a launchpad.
 *
 * @throws {NotOnLaunchpadError} When the launchpad never launched this token.
 */
export function readMarket(
  client: PublicClient,
  network: LaunchpadNetwork,
  launchpad: LaunchpadId,
  token: Address,
): Promise<LaunchMarket> {
  switch (launchpad) {
    case 'gamapad':
      return readGamapad(client, network, token);
    case 'deuslaunch':
      return readDeusLaunch(client, network, token);
    case 'jakdupump':
      return readJakduPump(client, network, token);
    case 'joseon':
      return readJoseon(client, network, token);
    case 'floor1':
      return readFloor1(client, network, token);
    case 'notus':
      return readNotus(client, network, token);
    case 'gasok':
      return readGasok(client, network, token);
    case 'giwamarkets':
      return readGiwaMarkets(client, network, token);
    case 'giwadotfun':
      return readGiwadotfun(client, network, token);
    case 'giwatools':
      return readGiwaTools(client, network, token);
    case 'gamalaunchpad':
      return readGamaLaunchpad(client, network, token);
    case 'naruswap':
      return readNaruswap(client, network, token);
    case 'ammora':
      return readAmmora(client, network, token);
    case 'giwater':
      return readGiwater(client, network, token);
    case 'gamawin':
      return readGamaWin(client, network, token);
    case 'custos':
      return readCustos(client, network, token);
    case 'vorda':
      return readVorda(client, network, token);
    case 'soom':
      return readSoom(client, network, token);
    default: {
      const never: never = launchpad;
      throw new Error(`Unknown launchpad: ${String(never)}`);
    }
  }
}

/**
 * Finds the launchpad that launched a token, from the chain alone.
 *
 * The pool checks come last and are the weakest: anyone can open a pool on
 * those factories, so a hit there means tradable, not launched by. Giwater is
 * a DEX and nothing more, so it answers only for a token nobody else claims.
 */
export async function detectLaunchpad(
  client: PublicClient,
  network: LaunchpadNetwork,
  token: Address,
): Promise<LaunchpadId | null> {
  const has = (check: Promise<boolean>) => check.catch(() => false);
  const notZero = (value: Address) => value !== zeroAddress;

  const checks: readonly (readonly [LaunchpadId, Promise<boolean>])[] = [
    [
      'gamapad',
      has(
        client
          .readContract({ address: network.gamapad.factory, abi: gamaFactoryAbi, functionName: 'curveOf', args: [token] })
          .then(notZero),
      ),
    ],
    [
      'joseon',
      has(
        client
          .readContract({ address: network.joseon.registry, abi: joseonRegistryAbi, functionName: 'launches', args: [token] })
          .then((launch) => notZero(launch[2])),
      ),
    ],
    [
      'notus',
      has(
        client
          .readContract({ address: network.notus.launchpad, abi: notusAbi, functionName: 'curves', args: [token] })
          .then((curve) => curve[0] !== 0n),
      ),
    ],
    [
      'giwamarkets',
      has(
        client
          .readContract({ address: network.giwamarkets.pump, abi: giwaPumpAbi, functionName: 'curves', args: [token] })
          .then((curve) => notZero(curve[0])),
      ),
    ],
    [
      'giwadotfun',
      has(
        client
          .readContract({ address: network.giwadotfun.launchpad, abi: giwadotfunAbi, functionName: 'getTokenInfo', args: [token] })
          .then((info) => notZero(info[1])),
      ),
    ],
    [
      'giwatools',
      has(
        client
          .readContract({ address: network.giwatools.launchpad, abi: giwaToolsAbi, functionName: 'tokens', args: [token] })
          .then((info) => notZero(info[0])),
      ),
    ],
    [
      'floor1',
      has(
        client
          .readContract({ address: network.floor1.market, abi: floor1MarketAbi, functionName: 'curve', args: [token] })
          .then((curve) => notZero(curve[0])),
      ),
    ],
    ['gamalaunchpad', has(readGamaCurve(client, network, token).then((found) => found !== null))],
    [
      'naruswap',
      has(
        client.readContract({ address: network.naruswap.factory, abi: naruFactoryAbi, functionName: 'isIssued', args: [token] }),
      ),
    ],
    [
      'ammora',
      ammoraMainPool(network, token)
        ? Promise.resolve(true)
        : has(
            client
              .readContract({ address: network.ammora.factory, abi: ammoraFactoryAbi, functionName: 'curveForToken', args: [token] })
              .then(notZero),
          ),
    ],
    [
      'gamawin',
      has(
        client
          .readContract({ address: network.gamawin.factory, abi: gamaWinFactoryAbi, functionName: 'launch', args: [token] })
          .then((launch) => notZero(launch.curve)),
      ),
    ],
    ['custos', has(custosLaunchId(client, network, token).then((id) => id !== null))],
    [
      'vorda',
      has(
        client
          .readContract({ address: network.vorda.launchpad, abi: vordaLaunchpadAbi, functionName: 'getCurve', args: [token] })
          .then((curve) => notZero(curve.creator)),
      ),
    ],
    [
      'soom',
      has(
        client
          .readContract({ address: network.soom.factory, abi: soomFactoryAbi, functionName: 'launchOf', args: [token] })
          .then((launch) => launch.createdAt !== 0),
      ),
    ],
    [
      'deuslaunch',
      has(
        client
          .readContract({ address: network.deuslaunch.factory, abi: deusFactoryAbi, functionName: 'getLaunchedToken', args: [token] })
          .then((info) => info.exists),
      ),
    ],
    ['jakdupump', has(readPool(client, network.jakdupump.dexFactory, token, network.weth).then(notZero))],
    ['gasok', has(readPool(client, network.gasok.dexFactory, token, network.weth).then(notZero))],
    ['giwater', has(readGiwaterPools(client, network, token).then((pools) => pools.length > 0))],
  ];

  const results = await Promise.all(checks.map(([, check]) => check));
  const hit = results.findIndex(Boolean);
  return hit === -1 ? null : checks[hit]![0];
}

// --- bonding curves --------------------------------------------------------

async function readGamapad(client: PublicClient, network: LaunchpadNetwork, token: Address): Promise<LaunchMarket> {
  const g = network.gamapad;
  const curve = await client.readContract({ address: g.factory, abi: gamaFactoryAbi, functionName: 'curveOf', args: [token] });
  if (curve === zeroAddress) throw new NotOnLaunchpadError('gamapad', token);

  const [phase, reserveEth, graduationEth, creatorTaxBps, baseFeeBps] = await Promise.all([
    client.readContract({ address: curve, abi: gamaCurveAbi, functionName: 'phase' }),
    client.readContract({ address: curve, abi: gamaCurveAbi, functionName: 'reserveEth' }),
    client.readContract({ address: curve, abi: gamaCurveAbi, functionName: 'graduationEth' }),
    client.readContract({ address: curve, abi: gamaCurveAbi, functionName: 'creatorTaxBps' }),
    client.readContract({ address: g.feePolicy, abi: gamaFeePolicyAbi, functionName: 'baseFeeBps' }),
  ]);
  const maxTotalFeeBps = baseFeeBps + creatorTaxBps;
  const fees = `Each trade pays Gamapad ${baseFeeBps} bps plus a ${creatorTaxBps} bps creator tax.`;
  const shared = { launchpad: 'gamapad', token, venueFeeBps: maxTotalFeeBps } as const;

  if (phase === 2) {
    const key = await client.readContract({ address: g.hook, abi: gamaHookAbi, functionName: 'poolKey', args: [token] });
    const slot0Key = v4Slot0Key(key);
    const load = (slot: Hex) => client.readContract({ address: g.poolManager, abi: poolManagerAbi, functionName: 'extsload', args: [slot] });
    const [slot0, liquidity] = await Promise.all([load(slot0Key), load(v4LiquidityKey(slot0Key))]);
    const { sqrtPriceX96, protocolFee } = decodeV4Slot0(slot0);
    return {
      ...shared,
      phase: 'pool',
      progress: 1,
      // currency0 is ETH, so the pool prices tokens per ETH.
      priceWei: sqrtPriceX96 > 0n ? (Q192 * WAD) / (sqrtPriceX96 * sqrtPriceX96) : null,
      liquidityWei: v4EthDepth(BigInt(liquidity), sqrtPriceX96),
      buyable: true,
      sellable: true,
      venue: { kind: 'gama-pool', router: g.dexRouter, maxTotalFeeBps, dexProtocolFee: protocolFee },
      notes: [`Graduated to a Uniswap v4 pool whose liquidity the hook locks for good. ${fees}`],
    };
  }

  const [tokensOut] = await client.readContract({
    address: curve,
    abi: gamaCurveAbi,
    functionName: 'quoteBuy',
    args: [PROBE_WEI, false],
  });
  const waiting = phase === 1;
  return {
    ...shared,
    phase: waiting ? 'graduating' : 'curve',
    progress: ratio(reserveEth, graduationEth),
    priceWei: tokensOut > 0n ? (PROBE_WEI * WAD) / tokensOut : null,
    liquidityWei: reserveEth,
    buyable: !waiting,
    sellable: true,
    venue: { kind: 'gama-curve', curve, maxTotalFeeBps },
    notes: [
      `Bonding curve graduates at ${formatEther(graduationEth)} ETH. ${fees}`,
      ...(waiting ? ['The curve is full: buys stop until it graduates.'] : []),
    ],
  };
}

async function readJoseon(client: PublicClient, network: LaunchpadNetwork, token: Address): Promise<LaunchMarket> {
  const j = network.joseon;
  const launch = await client.readContract({ address: j.registry, abi: joseonRegistryAbi, functionName: 'launches', args: [token] });
  const curve = launch[2];
  const pair = launch[3];
  const state = launch[9];
  if (curve === zeroAddress) throw new NotOnLaunchpadError('joseon', token);

  if (state === 2) {
    const [wethInPair, tokensInPair] = await Promise.all([
      client.readContract({ address: j.weth, abi: erc20Abi, functionName: 'balanceOf', args: [pair] }),
      client.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [pair] }),
    ]);
    return {
      launchpad: 'joseon',
      token,
      phase: 'pool',
      progress: 1,
      priceWei: tokensInPair > 0n ? (wethInPair * WAD) / tokensInPair : null,
      liquidityWei: wethInPair,
      venueFeeBps: 30,
      buyable: true,
      sellable: true,
      venue: { kind: 'v2-router', router: j.dexRouter, weth: j.weth },
      notes: ['Graduated to a JoseonSwap pair, which charges 0.30% per swap.'],
    };
  }

  const [progress, priceWei, realEth] = await Promise.all([
    client.readContract({ address: curve, abi: joseonCurveAbi, functionName: 'getProgress' }),
    client.readContract({ address: curve, abi: joseonCurveAbi, functionName: 'getCurrentPrice' }),
    client.readContract({ address: curve, abi: joseonCurveAbi, functionName: 'realEthReserve' }),
  ]);
  const migrating = state === 1;
  return {
    launchpad: 'joseon',
    token,
    phase: migrating ? 'graduating' : 'curve',
    progress: ratio(progress, WAD),
    priceWei,
    liquidityWei: realEth,
    venueFeeBps: 200,
    buyable: !migrating,
    sellable: !migrating,
    venue: { kind: 'joseon-curve', curve },
    notes: [
      'Curve charges 2% each way, split 70/30 between creator and protocol.',
      ...(migrating ? ['Migrating to JoseonSwap: trading is paused until it completes.'] : []),
    ],
  };
}

async function readFloor1(client: PublicClient, network: LaunchpadNetwork, token: Address): Promise<LaunchMarket> {
  const market = network.floor1.market;
  const [creator, quote, , virtualQuote, virtualToken, realQuote, realToken, graduationQuote, , , , , , , , status] =
    await client.readContract({ address: market, abi: floor1MarketAbi, functionName: 'curve', args: [token] });
  if (creator === zeroAddress) throw new NotOnLaunchpadError('floor1', token);

  const active = status === FLOOR1_ACTIVE;
  const quotedInEth = getAddress(quote) === network.weth;
  const tradable = active && quotedInEth;
  // `quoteBuy` reverts once a market stops, so the fee is only readable before that.
  const quoted = active
    ? await client.readContract({ address: market, abi: floor1MarketAbi, functionName: 'quoteBuy', args: [token, PROBE_WEI] })
    : null;
  return {
    launchpad: 'floor1',
    token,
    phase: active ? 'curve' : 'closed',
    progress: active ? ratio(realQuote, graduationQuote) : 1,
    // The curve prices against its virtual and real reserves together.
    priceWei: ((virtualQuote + realQuote) * WAD) / (virtualToken + realToken),
    liquidityWei: realQuote,
    venueFeeBps: quoted ? Number(((quoted[1] + quoted[2]) * 10_000n) / PROBE_WEI) : null,
    buyable: tradable,
    sellable: tradable,
    venue: { kind: 'floor1', market },
    notes: [
      `The market stops at ${formatEther(graduationQuote)} ETH, and Floor1 has no migrator set, so a token that reaches it cannot trade at all.`,
      ...(quotedInEth ? [] : ['This token is quoted in an ERC-20, which this wallet does not trade.']),
      ...(active ? [] : ['This token reached its target and has stopped trading.']),
    ],
  };
}

async function readNotus(client: PublicClient, network: LaunchpadNetwork, token: Address): Promise<LaunchMarket> {
  const launchpad = network.notus.launchpad;
  const [vEth, vToken, realEth, sold, graduated, , quoteAsset] = await client.readContract({
    address: launchpad,
    abi: notusAbi,
    functionName: 'curves',
    args: [token],
  });
  if (vEth === 0n) throw new NotOnLaunchpadError('notus', token);

  const [curveSupply, feeBps] = await Promise.all([
    client.readContract({ address: launchpad, abi: notusAbi, functionName: 'CURVE_SUPPLY' }),
    client.readContract({ address: launchpad, abi: notusAbi, functionName: 'feeBps' }),
  ]);
  const quotedInEth = quoteAsset === zeroAddress;
  const tradable = quotedInEth && !graduated;
  return {
    launchpad: 'notus',
    token,
    phase: graduated ? 'closed' : 'curve',
    progress: graduated ? 1 : ratio(sold, curveSupply),
    priceWei: (vEth * WAD) / vToken,
    liquidityWei: realEth,
    venueFeeBps: Number(feeBps),
    buyable: tradable,
    sellable: tradable,
    venue: { kind: 'notus', launchpad },
    notes: [
      'Tokens cannot move between wallets until graduation, and Notus has no DEX migrator set on GIWA.',
      ...(quotedInEth ? [] : ['This token is quoted in an ERC-20, which this wallet does not trade.']),
      ...(graduated ? ['Graduated with nowhere to migrate: the token has no market.'] : []),
    ],
  };
}

async function readGiwaMarkets(client: PublicClient, network: LaunchpadNetwork, token: Address): Promise<LaunchMarket> {
  const pump = network.giwamarkets.pump;
  const [creator, vToken, vEth, realEth, , , graduated, pool] = await client.readContract({
    address: pump,
    abi: giwaPumpAbi,
    functionName: 'curves',
    args: [token],
  });
  if (creator === zeroAddress) throw new NotOnLaunchpadError('giwamarkets', token);

  if (graduated && pool !== zeroAddress) {
    const [reserveEth, reserveToken] = await Promise.all([
      client.readContract({ address: pool, abi: giwaPumpPoolAbi, functionName: 'reserveEth' }),
      client.readContract({ address: pool, abi: giwaPumpPoolAbi, functionName: 'reserveToken' }),
    ]);
    return {
      launchpad: 'giwamarkets',
      token,
      phase: 'pool',
      progress: 1,
      priceWei: reserveToken > 0n ? (reserveEth * WAD) / reserveToken : null,
      liquidityWei: reserveEth,
      venueFeeBps: 30,
      buyable: true,
      sellable: true,
      venue: { kind: 'gm-pool', pool, pump },
      notes: ['Graduated to its own constant-product pool. Its LP shares are burned.'],
    };
  }

  const [progressBps, feeBps] = await Promise.all([
    client.readContract({ address: pump, abi: giwaPumpAbi, functionName: 'progressBps', args: [token] }),
    client.readContract({ address: pump, abi: giwaPumpAbi, functionName: 'FEE_BPS' }),
  ]);
  return {
    launchpad: 'giwamarkets',
    token,
    phase: 'curve',
    progress: ratio(progressBps, 10_000n),
    priceWei: vToken > 0n ? (vEth * WAD) / vToken : null,
    liquidityWei: realEth,
    venueFeeBps: Number(feeBps),
    buyable: true,
    sellable: true,
    venue: { kind: 'gm-curve', pump },
    notes: ['Tokens are locked to the curve until graduation, so they cannot be sent to another wallet yet.'],
  };
}

async function readGiwadotfun(client: PublicClient, network: LaunchpadNetwork, token: Address): Promise<LaunchMarket> {
  const g = network.giwadotfun;
  const [, creator, , nativeCollected, , graduated, pair] = await client
    .readContract({ address: g.launchpad, abi: giwadotfunAbi, functionName: 'getTokenInfo', args: [token] })
    .catch(() => {
      throw new NotOnLaunchpadError('giwadotfun', token);
    });
  if (creator === zeroAddress) throw new NotOnLaunchpadError('giwadotfun', token);

  const risk = 'The Giwadotfun owner can withdraw the ETH backing its curves, and its LP is not locked.';
  if (graduated) {
    const [wethInPair, tokensInPair] = await Promise.all([
      client.readContract({ address: network.weth, abi: erc20Abi, functionName: 'balanceOf', args: [pair] }),
      client.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [pair] }),
    ]);
    return {
      launchpad: 'giwadotfun',
      token,
      phase: 'pool',
      progress: 1,
      priceWei: tokensInPair > 0n ? (wethInPair * WAD) / tokensInPair : null,
      liquidityWei: wethInPair,
      venueFeeBps: 25,
      buyable: true,
      sellable: true,
      venue: { kind: 'v2-router', router: g.dexRouter, weth: network.weth },
      notes: ['Graduated to a Uniswap V2 fork that charges 0.25% per swap.', risk],
    };
  }

  const [progressBps, quote] = await Promise.all([
    client.readContract({ address: g.launchpad, abi: giwadotfunAbi, functionName: 'getProgress', args: [token] }),
    client.readContract({ address: g.launchpad, abi: giwadotfunAbi, functionName: 'getBuyQuote', args: [token, PROBE_WEI] }),
  ]);
  return {
    launchpad: 'giwadotfun',
    token,
    phase: 'curve',
    progress: ratio(progressBps, 10_000n),
    priceWei: quote[0] > 0n ? (PROBE_WEI * WAD) / quote[0] : null,
    liquidityWei: nativeCollected,
    venueFeeBps: 100,
    buyable: true,
    sellable: true,
    venue: { kind: 'gdf-curve', launchpad: g.launchpad },
    notes: ['Tokens are locked to the curve until graduation.', risk],
  };
}

async function readGiwaTools(client: PublicClient, network: LaunchpadNetwork, token: Address): Promise<LaunchMarket> {
  const launchpad = network.giwatools.launchpad;
  const info = await client.readContract({ address: launchpad, abi: giwaToolsAbi, functionName: 'tokens', args: [token] });
  const creator = info[0];
  const creatorFeeBps = info[8];
  const vEth = info[9];
  const vToken = info[10];
  const realEth = info[11];
  const graduated = info[13];
  if (creator === zeroAddress) throw new NotOnLaunchpadError('giwatools', token);

  const progress = await client.readContract({ address: launchpad, abi: giwaToolsAbi, functionName: 'getProgress', args: [token] });
  return {
    launchpad: 'giwatools',
    token,
    phase: graduated ? 'closed' : 'curve',
    progress: graduated ? 1 : ratio(progress, 100n),
    priceWei: vToken > 0n ? (vEth * WAD) / vToken : null,
    liquidityWei: realEth,
    venueFeeBps: 100 + Number(creatorFeeBps),
    buyable: !graduated,
    sellable: !graduated,
    venue: { kind: 'giwatools', launchpad },
    notes: [
      'GiwaTools has no DEX configured: a token that reaches its 24 ETH target stops trading and its ETH stays in the contract.',
    ],
  };
}

/** The GamaLaunchpad that launched a token, with its curve. Null when neither did. */
async function readGamaCurve(client: PublicClient, network: LaunchpadNetwork, token: Address) {
  const reads = network.gamalaunchpad.launchpads.map(async (launchpad) => ({
    launchpad,
    curve: await client.readContract({ address: launchpad, abi: gamaLaunchpadAbi, functionName: 'curves', args: [token] }),
  }));
  return (await Promise.all(reads)).find(({ curve }) => curve[0] !== zeroAddress) ?? null;
}

/** The launchpad's own fee on every trade, plus the token creator's where the launchpad has one. */
async function readGamaTradeFeeBps(client: PublicClient, launchpad: Address, token: Address): Promise<number> {
  const [tradeFeeBps, creatorFeeBps] = await Promise.all([
    client.readContract({ address: launchpad, abi: gamaLaunchpadAbi, functionName: 'tradeFeeBps' }),
    // The first launchpads have no creator fee, and no view to say so.
    client
      .readContract({ address: launchpad, abi: gamaLaunchpadAbi, functionName: 'creatorFees', args: [token] })
      .then(([, bps]) => bps)
      .catch(() => 0n),
  ]);
  return Number(tradeFeeBps + creatorFeeBps);
}

async function readGamaLaunchpad(client: PublicClient, network: LaunchpadNetwork, token: Address): Promise<LaunchMarket> {
  const found = await readGamaCurve(client, network, token);
  if (!found) throw new NotOnLaunchpadError('gamalaunchpad', token);
  const { launchpad, curve } = found;
  const [, virtualEth, virtualToken, realEth, realToken, graduated] = curve;
  const g = network.gamalaunchpad;

  // The later launchpads swap their graduated tokens against the pair themselves, taking their fees on the way.
  if (graduated && g.poolLaunchpads.includes(launchpad)) {
    const pair = await client.readContract({ address: token, abi: gamaLaunchTokenAbi, functionName: 'pair' });
    const [wethInPair, tokensInPair, feeBps] = await Promise.all([
      client.readContract({ address: network.weth, abi: erc20Abi, functionName: 'balanceOf', args: [pair] }),
      client.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [pair] }),
      readGamaTradeFeeBps(client, launchpad, token),
    ]);
    return {
      launchpad: 'gamalaunchpad',
      token,
      phase: 'pool',
      progress: 1,
      priceWei: tokensInPair > 0n ? (wethInPair * WAD) / tokensInPair : null,
      liquidityWei: wethInPair,
      venueFeeBps: V2_FEE_BPS + feeBps,
      buyable: true,
      sellable: true,
      venue: { kind: 'gamalaunchpad', launchpad },
      notes: [
        `Graduated to a Uniswap V2 pair whose LP tokens were burned, traded through its launchpad: swaps pay 0.30% plus ${feeBps} bps of launchpad and creator fees.`,
      ],
    };
  }

  if (graduated) {
    const pair = await client.readContract({ address: token, abi: gamaLaunchTokenAbi, functionName: 'pair' });
    const [wethInPair, tokensInPair, taxBps] = await Promise.all([
      client.readContract({ address: network.weth, abi: erc20Abi, functionName: 'balanceOf', args: [pair] }),
      client.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [pair] }),
      // The first launchpad's tokens have no tax, and no view to say so.
      client.readContract({ address: token, abi: gamaLaunchTokenAbi, functionName: 'dexTaxBps' }).catch(() => 0n),
    ]);
    return {
      launchpad: 'gamalaunchpad',
      token,
      phase: 'pool',
      progress: 1,
      priceWei: tokensInPair > 0n ? (wethInPair * WAD) / tokensInPair : null,
      liquidityWei: wethInPair,
      venueFeeBps: V2_FEE_BPS + Number(taxBps),
      buyable: true,
      sellable: true,
      venue: { kind: 'v2-router-fot', router: g.dexRouter, weth: network.weth },
      notes: [
        'Graduated to a Uniswap V2 pair whose LP tokens were burned. Swaps pay 0.30%.',
        ...(taxBps > 0n ? [`The token also taxes every pool trade ${taxBps} bps, in the transfer itself.`] : []),
      ],
    };
  }

  const [curveSupply, feeBps] = await Promise.all([
    client.readContract({ address: launchpad, abi: gamaLaunchpadAbi, functionName: 'curveSupply' }),
    readGamaTradeFeeBps(client, launchpad, token),
  ]);
  return {
    launchpad: 'gamalaunchpad',
    token,
    phase: 'curve',
    progress: ratio(curveSupply - realToken, curveSupply),
    priceWei: virtualToken > 0n ? (virtualEth * WAD) / virtualToken : null,
    liquidityWei: realEth,
    venueFeeBps: feeBps,
    buyable: true,
    sellable: true,
    venue: { kind: 'gamalaunchpad', launchpad },
    notes: ['The curve sells out and graduates on very little ETH, so one buy can end it.'],
  };
}

async function readAmmora(client: PublicClient, network: LaunchpadNetwork, token: Address): Promise<LaunchMarket> {
  const a = network.ammora;
  const main = ammoraMainPool(network, token);
  if (main) return readAmmoraMainPool(client, network, token, main);
  const curve = await client.readContract({ address: a.factory, abi: ammoraFactoryAbi, functionName: 'curveForToken', args: [token] });
  if (curve === zeroAddress) throw new NotOnLaunchpadError('ammora', token);

  const read = <T extends 'status' | 'quoteToken' | 'quoteReserve' | 'migrationQuoteThreshold' | 'currentFeeBps' | 'canonicalPool'>(
    functionName: T,
  ) => client.readContract({ address: curve, abi: ammoraCurveAbi, functionName });
  const [status, quoteToken, reserve, threshold] = await Promise.all([
    read('status'),
    read('quoteToken'),
    read('quoteReserve'),
    read('migrationQuoteThreshold'),
  ]);
  const inEth = getAddress(quoteToken) === network.weth;
  const shared = { launchpad: 'ammora', token } as const;

  if (status === AMMORA_MIGRATED) {
    const pool = await read('canonicalPool');
    const liquidityWei = await client.readContract({ address: network.weth, abi: erc20Abi, functionName: 'balanceOf', args: [pool] });
    // These pools are small: a probe sized for a curve would itself be out of range.
    const probe = liquidityWei / 100n < PROBE_WEI ? liquidityWei / 100n : PROBE_WEI;
    const [tokensOut, feeBps] = await Promise.all([
      probe === 0n
        ? null
        : client
            .readContract({ address: pool, abi: ammoraPoolAbi, functionName: 'quoteExactIn', args: [network.weth, probe] })
            .catch(() => null),
      client.readContract({ address: pool, abi: ammoraPoolAbi, functionName: 'currentFeeBps' }).catch(() => null),
    ]);
    const live = inEth && tokensOut !== null && tokensOut > 0n;
    return {
      ...shared,
      phase: live ? 'pool' : 'closed',
      progress: 1,
      priceWei: live ? (probe * WAD) / tokensOut : null,
      liquidityWei,
      venueFeeBps: feeBps === null ? null : Number(feeBps),
      buyable: live,
      sellable: live,
      venue: { kind: 'ammora-pool', router: a.dexRouter, pool },
      notes: [
        `Migrated to an Ammora pool that holds ${formatEther(liquidityWei)} ETH. It refuses a trade that would move the price out of its range, so only a small order fills.`,
        ...(live ? [] : ['The pool does not quote even a tiny buy, so the token has no market right now.']),
      ],
    };
  }

  const trading = status === AMMORA_TRADING && inEth;
  const [quote, feeBps] = await Promise.all([
    trading
      ? client
          .readContract({ address: curve, abi: ammoraCurveAbi, functionName: 'quoteExactInput', args: [PROBE_WEI, false] })
          .catch(() => null)
      : null,
    read('currentFeeBps').catch(() => null),
  ]);
  const spent = quote ? PROBE_WEI - quote[0].amountLeft : 0n;
  const tokensOut = quote ? quote[0].amountOut : 0n;
  return {
    ...shared,
    phase: status === AMMORA_TRADING ? 'curve' : 'graduating',
    progress: ratio(reserve, threshold),
    priceWei: tokensOut > 0n ? (spent * WAD) / tokensOut : null,
    liquidityWei: reserve,
    venueFeeBps: feeBps === null ? null : Number(feeBps),
    buyable: trading,
    sellable: trading,
    venue: { kind: 'ammora-curve', adapter: a.adapter, curve },
    notes: [
      ...(status === AMMORA_TRADING ? [] : ['The curve is not trading: it is between its sale and its pool.']),
      ...(inEth ? [] : ['Priced in a token other than ETH, which this wallet does not trade.']),
      ...(trading ? ['A buy larger than what the curve has left fills what it can and returns the rest.'] : []),
    ],
  };
}

// --- instant pools ---------------------------------------------------------

async function readDeusLaunch(client: PublicClient, network: LaunchpadNetwork, token: Address): Promise<LaunchMarket> {
  const d = network.deuslaunch;
  const info = await client.readContract({ address: d.factory, abi: deusFactoryAbi, functionName: 'getLaunchedToken', args: [token] });
  if (!info.exists) throw new NotOnLaunchpadError('deuslaunch', token);

  const supported = info.dexId === 0n && getAddress(info.pairedToken) === network.weth;
  const pool = await readPool(client, d.dexFactory, token, info.pairedToken, info.poolFee);
  const [spot, status, block, maxWallet, maxTx] = await Promise.all([
    readV3Spot(client, network.weth, token, pool),
    client.readContract({ address: d.factory, abi: deusFactoryAbi, functionName: 'graduationStatus', args: [token] }),
    client.getBlockNumber(),
    client.readContract({ address: token, abi: deusTokenAbi, functionName: 'maxWalletLimit' }),
    client.readContract({ address: token, abi: deusTokenAbi, functionName: 'maxTxLimit' }),
  ]);
  const [paired, threshold, graduated] = status;
  const restricted = block <= info.restrictionsEndBlock;
  return {
    launchpad: 'deuslaunch',
    token,
    phase: 'pool',
    progress: graduated ? 1 : ratio(paired, threshold),
    ...spot,
    venueFeeBps: info.poolFee / 100,
    buyable: supported,
    sellable: supported,
    venue: { kind: 'v3-router02', router: d.dexRouter, fee: info.poolFee },
    notes: [
      ...(restricted
        ? [
            `Launch limits run until block ${info.restrictionsEndBlock}: at most ${formatEther(maxWallet)} tokens per wallet and ${formatEther(maxTx)} bought in total.`,
          ]
        : []),
      ...(supported ? [] : ['Launched on a DEX or pair this wallet does not trade.']),
    ],
  };
}

async function readJakduPump(client: PublicClient, network: LaunchpadNetwork, token: Address): Promise<LaunchMarket> {
  const j = network.jakdupump;
  const pool = await readPool(client, j.dexFactory, token, network.weth);
  if (pool === zeroAddress) throw new NotOnLaunchpadError('jakdupump', token);
  return {
    launchpad: 'jakdupump',
    token,
    phase: 'pool',
    progress: null,
    ...(await readV3Spot(client, network.weth, token, pool)),
    venueFeeBps: ONE_PERCENT_TIER / 100,
    buyable: true,
    sellable: true,
    venue: { kind: 'v3-router', router: j.dexRouter, fee: ONE_PERCENT_TIER },
    notes: ['Trades on a Uniswap V3 pool from launch, with no bonding curve.'],
  };
}

async function readGasok(client: PublicClient, network: LaunchpadNetwork, token: Address): Promise<LaunchMarket> {
  const g = network.gasok;
  const pool = await readPool(client, g.dexFactory, token, network.weth);
  if (pool === zeroAddress) throw new NotOnLaunchpadError('gasok', token);
  return {
    launchpad: 'gasok',
    token,
    phase: 'pool',
    progress: null,
    ...(await readV3Spot(client, network.weth, token, pool)),
    venueFeeBps: ONE_PERCENT_TIER / 100,
    buyable: true,
    sellable: true,
    venue: { kind: 'v3-router02', router: g.dexRouter, fee: ONE_PERCENT_TIER },
    notes: ['Trades on a Uniswap V3 pool from launch, with no bonding curve or graduation.'],
  };
}

async function readNaruswap(client: PublicClient, network: LaunchpadNetwork, token: Address): Promise<LaunchMarket> {
  const n = network.naruswap;
  const [issued, pair] = await Promise.all([
    client.readContract({ address: n.factory, abi: naruFactoryAbi, functionName: 'isIssued', args: [token] }),
    client.readContract({ address: n.dexFactory, abi: v2FactoryAbi, functionName: 'getPair', args: [token, network.weth] }),
  ]);
  if (!issued) throw new NotOnLaunchpadError('naruswap', token);

  const [wethInPair, tokensInPair] = await Promise.all([
    client.readContract({ address: network.weth, abi: erc20Abi, functionName: 'balanceOf', args: [pair] }),
    client.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [pair] }),
  ]);
  const live = pair !== zeroAddress && wethInPair >= DRAINED_POOL_WEI;
  return {
    launchpad: 'naruswap',
    token,
    phase: live ? 'pool' : 'closed',
    progress: null,
    priceWei: live && tokensInPair > 0n ? (wethInPair * WAD) / tokensInPair : null,
    liquidityWei: wethInPair,
    venueFeeBps: V2_FEE_BPS,
    buyable: live,
    sellable: live,
    venue: { kind: 'v2-router', router: n.dexRouter, weth: network.weth },
    notes: [
      'Issued by Naruswap\'s operator, not an open launch. Trades on a V2 fork that charges 0.30% per swap.',
      ...(live ? [] : ['The issuer has withdrawn this pool\'s liquidity, so the token has no market.']),
    ],
  };
}

/** A Giwater pool that pairs a token with ETH, with what it holds in range right now. */
interface GiwaterPool {
  key: InfinityPoolKey;
  ethIsCurrency0: boolean;
  sqrtPriceX96: bigint;
  /** ETH the in-range liquidity stands for at the current price. A measure of depth, not a balance. */
  ethDepth: bigint;
}

/** The id an Infinity pool manager files a pool under. */
export function infinityPoolId(key: InfinityPoolKey): Hex {
  return keccak256(
    encodeAbiParameters(
      [{ type: 'address' }, { type: 'address' }, { type: 'address' }, { type: 'address' }, { type: 'uint24' }, { type: 'bytes32' }],
      [key.currency0, key.currency1, key.hooks, key.poolManager, key.fee, key.parameters],
    ),
  );
}

/** The hookless pools a token could have against ETH: native and wrapped, on each tier. */
export function giwaterPoolKeys(network: LaunchpadNetwork, token: Address): InfinityPoolKey[] {
  const wethFirst = BigInt(network.weth) < BigInt(token);
  const pairs: readonly (readonly [Address, Address])[] = [
    [zeroAddress, token],
    wethFirst ? [network.weth, token] : [token, network.weth],
  ];
  return pairs.flatMap(([currency0, currency1]) =>
    GIWATER_TIERS.map(({ fee, tickSpacing }) => ({
      currency0,
      currency1,
      hooks: zeroAddress,
      poolManager: network.giwater.poolManager,
      fee,
      parameters: pad(toHex(tickSpacing << 16), { size: 32 }),
    })),
  );
}

/** The token's ETH pools on Giwater that hold liquidity, deepest first. */
async function readGiwaterPools(client: PublicClient, network: LaunchpadNetwork, token: Address): Promise<GiwaterPool[]> {
  const manager = network.giwater.poolManager;
  const pools = await Promise.all(
    giwaterPoolKeys(network, token).map(async (key): Promise<GiwaterPool | null> => {
      const id = infinityPoolId(key);
      const [slot0, liquidity] = await Promise.all([
        client.readContract({ address: manager, abi: infinityPoolManagerAbi, functionName: 'getSlot0', args: [id] }),
        client.readContract({ address: manager, abi: infinityPoolManagerAbi, functionName: 'getLiquidity', args: [id] }),
      ]);
      const sqrtPriceX96 = slot0[0];
      if (sqrtPriceX96 === 0n || liquidity === 0n) return null;
      const ethIsCurrency0 = getAddress(key.currency1) === getAddress(token);
      const ethDepth = ethIsCurrency0 ? (liquidity << 96n) / sqrtPriceX96 : (liquidity * sqrtPriceX96) >> 96n;
      return { key, ethIsCurrency0, sqrtPriceX96, ethDepth };
    }),
  );
  return pools.filter((pool): pool is GiwaterPool => pool !== null).sort((a, b) => (a.ethDepth < b.ethDepth ? 1 : a.ethDepth > b.ethDepth ? -1 : 0));
}

async function readGiwater(client: PublicClient, network: LaunchpadNetwork, token: Address): Promise<LaunchMarket> {
  const [pools, decimals] = await Promise.all([
    readGiwaterPools(client, network, token),
    client.readContract({ address: token, abi: erc20Abi, functionName: 'decimals' }).catch(() => 18),
  ]);
  const pool = pools[0];
  if (!pool) throw new NotOnLaunchpadError('giwater', token);

  // The pool prices currency1 per currency0 in base units, so a whole token's worth follows from its decimals.
  const squared = pool.sqrtPriceX96 * pool.sqrtPriceX96;
  const unit = 10n ** BigInt(decimals);
  const native = pool.key.currency0 === zeroAddress;
  return {
    launchpad: 'giwater',
    token,
    phase: 'pool',
    progress: null,
    priceWei: pool.ethIsCurrency0 ? (Q192 * unit) / squared : (squared * unit) / Q192,
    liquidityWei: pool.ethDepth,
    venueFeeBps: pool.key.fee / 100,
    buyable: true,
    sellable: true,
    venue: { kind: 'giwater', adapter: network.giwater.adapter, key: pool.key },
    notes: [
      `Trades on Giwater, a PancakeSwap Infinity DEX, in its ${native ? 'ETH' : 'WETH'} pool at a ${pool.key.fee / 10_000}% fee${pools.length > 1 ? `, the deepest of ${pools.length}` : ''}.`,
      'Anyone can open a pool here, so it says nothing about who made the token. Liquidity is concentrated, and a large order can run past it.',
    ],
  };
}

/** The pool Ammora opened itself for a token, if the registry lists one. */
function ammoraMainPool(network: LaunchpadNetwork, token: Address): Address | null {
  const address = getAddress(token);
  return network.ammora.mainPools.find((listed) => listed.token === address)?.pool ?? null;
}

/** A pool Ammora opened itself, which only its main router trades. Its token can have any decimals: tAMM has six. */
async function readAmmoraMainPool(client: PublicClient, network: LaunchpadNetwork, token: Address, pool: Address): Promise<LaunchMarket> {
  const [liquidityWei, decimals, feeBps] = await Promise.all([
    client.readContract({ address: network.weth, abi: erc20Abi, functionName: 'balanceOf', args: [pool] }),
    client.readContract({ address: token, abi: erc20Abi, functionName: 'decimals' }),
    client.readContract({ address: pool, abi: ammoraPoolAbi, functionName: 'currentFeeBps' }).catch(() => null),
  ]);
  const probe = liquidityWei / 100n < PROBE_WEI ? liquidityWei / 100n : PROBE_WEI;
  const tokensOut =
    probe === 0n
      ? null
      : await client
          .readContract({ address: pool, abi: ammoraPoolAbi, functionName: 'quoteExactIn', args: [network.weth, probe] })
          .catch(() => null);
  const live = tokensOut !== null && tokensOut > 0n;
  return {
    launchpad: 'ammora',
    token,
    phase: live ? 'pool' : 'closed',
    progress: null,
    priceWei: live ? (probe * 10n ** BigInt(decimals)) / tokensOut : null,
    liquidityWei,
    venueFeeBps: feeBps === null ? null : Number(feeBps),
    buyable: live,
    sellable: live,
    venue: { kind: 'ammora-pool', router: network.ammora.mainRouter, pool },
    notes: [
      `Trades in a pool Ammora opened itself, which holds ${formatEther(liquidityWei)} ETH, through Ammora's main router.`,
      ...(live ? [] : ['The pool does not quote even a tiny buy, so the token has no market right now.']),
    ],
  };
}

async function readGamaWin(client: PublicClient, network: LaunchpadNetwork, token: Address): Promise<LaunchMarket> {
  const g = network.gamawin;
  const launch = await client
    .readContract({ address: g.factory, abi: gamaWinFactoryAbi, functionName: 'launch', args: [token] })
    .catch((error: unknown) => {
      if (revertedWith(error, 'UnknownLaunch')) return null;
      throw error;
    });
  if (!launch || launch.curve === zeroAddress) throw new NotOnLaunchpadError('gamawin', token);

  // A curve and the pool it graduates to share one key, and so one id in the manager.
  const id = v4PoolId(launch.key);
  const [[config, state], [sqrtPriceX96, , lpFee, liquidity]] = await Promise.all([
    client.readContract({ address: g.poolManager, abi: gamaWinPoolManagerAbi, functionName: 'launchState', args: [id] }),
    client.readContract({ address: g.poolManager, abi: gamaWinPoolManagerAbi, functionName: 'poolState', args: [id] }),
  ]);

  const inEth = launch.quote === zeroAddress;
  const onPool = launch.phase === GAMAWIN_POOL;
  const live = inEth && (onPool || launch.phase === GAMAWIN_CURVE);
  const taxes = [
    ...(config.creatorTaxBps > 0 ? [`a ${config.creatorTaxBps} bps creator tax`] : []),
    ...(config.holderFeeBps > 0 ? [`a ${config.holderFeeBps} bps holder fee`] : []),
  ];
  const taxed = taxes.length > 0 ? ` plus ${taxes.join(' and ')}` : '';
  // Both phases tax every trade, the pool as much as the curve.
  const taxBps = config.creatorTaxBps + config.holderFeeBps;
  const shared = {
    launchpad: 'gamawin',
    token,
    // ETH is the zero address, so currency0: the manager prices tokens per ETH, on the curve as in the pool.
    priceWei: inEth && sqrtPriceX96 > 0n ? (Q192 * WAD) / (sqrtPriceX96 * sqrtPriceX96) : null,
    buyable: live,
    sellable: live,
    venue: { kind: 'gamawin', router: g.tradeRouter },
  } as const;
  const elsewhere = inEth ? [] : ['Priced in a token other than ETH, which this wallet does not trade.'];

  if (onPool) {
    return {
      ...shared,
      phase: 'pool',
      progress: 1,
      // The graduation seed is one full-range position, so this is its ETH.
      liquidityWei: inEth ? v4EthDepth(liquidity, sqrtPriceX96) : null,
      venueFeeBps: lpFee / 100 + config.poolFeeBps + taxBps,
      notes: [
        `Graduated to a Gama.win pool, whose liquidity is locked. Each trade pays the pool ${lpFee / 100} bps and Gama.win ${config.poolFeeBps} bps${taxed}.`,
        ...elsewhere,
      ],
    };
  }

  const graduating = launch.phase > GAMAWIN_CURVE && launch.phase < GAMAWIN_POOL;
  return {
    ...shared,
    phase: launch.phase === GAMAWIN_CURVE ? 'curve' : graduating ? 'graduating' : 'closed',
    progress: graduating ? 1 : ratio(state.principal, config.terms.target),
    liquidityWei: inEth ? state.principal : null,
    venueFeeBps: config.curveFeeBps + taxBps,
    notes: [
      ...(inEth ? [`Bonding curve graduates at ${formatEther(config.terms.target)} ETH. Each trade pays Gama.win ${config.curveFeeBps} bps${taxed}.`] : []),
      ...(config.maxBuyBps > 0
        ? [`One buy can take at most ${config.maxBuyBps / 100}% of the supply. A bigger one fails whole, so split it.`]
        : []),
      ...(graduating ? ['The curve is full and its pool is opening, so it does not trade right now.'] : []),
      ...elsewhere,
    ],
  };
}

/** Each Custos launchpad's tokens in launch order: the token of launch `id` is at `id - 1`. */
const custosTokens = new Map<Address, Address[]>();

/**
 * A Custos token's launch id. The launchpad creates each token itself, at a nonce
 * equal to the id, so the address follows from the id: the ids are worked forward
 * from those already known, and the chain is asked only how many there are.
 */
export async function custosLaunchId(client: PublicClient, network: LaunchpadNetwork, token: Address): Promise<number | null> {
  const launchpad = network.custos.launchpad;
  const target = getAddress(token);
  const known = custosTokens.get(launchpad) ?? [];
  custosTokens.set(launchpad, known);
  let index = known.indexOf(target);
  if (index >= 0) return index + 1;
  const count = Number(await client.readContract({ address: launchpad, abi: custosLaunchpadAbi, functionName: 'launchCount' }));
  for (let id = known.length + 1; id <= count; id++) known.push(getContractAddress({ from: launchpad, nonce: BigInt(id) }));
  index = known.indexOf(target);
  return index >= 0 ? index + 1 : null;
}

async function readCustos(client: PublicClient, network: LaunchpadNetwork, token: Address): Promise<LaunchMarket> {
  const launchpad = network.custos.launchpad;
  const id = await custosLaunchId(client, network, token);
  if (id === null) throw new NotOnLaunchpadError('custos', token);
  const launch = await client.readContract({ address: launchpad, abi: custosLaunchpadAbi, functionName: 'getLaunch', args: [BigInt(id)] });
  if (getAddress(launch.token) !== getAddress(token)) throw new NotOnLaunchpadError('custos', token);
  return {
    launchpad: 'custos',
    token,
    phase: 'curve',
    progress: null,
    // A constant product over a virtual ETH reserve, so the spot price is the ratio. Its tokens have 18 decimals.
    priceWei: launch.tokenReserve > 0n ? (launch.quoteReserve * WAD) / launch.tokenReserve : null,
    liquidityWei: launch.raised,
    venueFeeBps: 0,
    buyable: launch.tokenReserve > 0n,
    sellable: launch.raised > 0n,
    venue: { kind: 'custos', launchpad, id },
    notes: [
      `A curve that never graduates or closes, and takes no fee of its own. A sale can pay out at most the ${formatEther(launch.raised)} ETH this launch has raised.`,
    ],
  };
}

async function readVorda(client: PublicClient, network: LaunchpadNetwork, token: Address): Promise<LaunchMarket> {
  const v = network.vorda;
  const [curve, platformFeeBps] = await Promise.all([
    client.readContract({ address: v.launchpad, abi: vordaLaunchpadAbi, functionName: 'getCurve', args: [token] }),
    client.readContract({ address: v.launchpad, abi: vordaLaunchpadAbi, functionName: 'platformFeeBps' }),
  ]);
  if (curve.creator === zeroAddress) throw new NotOnLaunchpadError('vorda', token);
  const curveFeeBps = Number(platformFeeBps) + curve.creatorFeeBps;
  const fees = `Each curve trade pays Vorda ${platformFeeBps} bps and the token's creator ${curve.creatorFeeBps} bps.`;

  if (curve.migrated) {
    const pair = await client.readContract({
      address: v.dexFactory,
      abi: v2FactoryAbi,
      functionName: 'getPair',
      args: [token, network.weth],
    });
    const [wethInPair, tokensInPair] = await Promise.all([
      client.readContract({ address: network.weth, abi: erc20Abi, functionName: 'balanceOf', args: [pair] }),
      client.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [pair] }),
    ]);
    return {
      launchpad: 'vorda',
      token,
      phase: 'pool',
      progress: 1,
      priceWei: tokensInPair > 0n ? (wethInPair * WAD) / tokensInPair : null,
      liquidityWei: wethInPair,
      venueFeeBps: V2_FEE_BPS,
      buyable: true,
      sellable: true,
      venue: { kind: 'v2-router', router: v.dexRouter, weth: network.weth },
      notes: ['Graduated to Vorda\'s own Uniswap V2 fork, whose LP tokens were burned. Swaps pay 0.30%, and the creator fee ends with the curve.'],
    };
  }

  // The curve is a constant product over virtual reserves, so its target follows from where it started.
  const startEth = curve.virtualEth - curve.realEth;
  const startTokens = curve.virtualToken + curve.tokensSold;
  const targetEth = startTokens > VORDA_CURVE_SUPPLY ? (startEth * VORDA_CURVE_SUPPLY) / (startTokens - VORDA_CURVE_SUPPLY) : null;
  const milli = 10n ** 15n;
  const graduating = curve.graduated;
  return {
    launchpad: 'vorda',
    token,
    phase: graduating ? 'graduating' : 'curve',
    progress: ratio(curve.tokensSold, VORDA_CURVE_SUPPLY),
    priceWei: curve.virtualToken > 0n ? (curve.virtualEth * WAD) / curve.virtualToken : null,
    liquidityWei: curve.realEth,
    venueFeeBps: curveFeeBps,
    buyable: !graduating,
    sellable: !graduating && curve.tokensSold > 0n,
    venue: { kind: 'vorda', launchpad: v.launchpad },
    notes: [
      `The curve graduates when its 800M tokens sell out${targetEth === null ? '' : `, at about ${formatEther((targetEth / milli) * milli)} ETH`}. ${fees}`,
      'A buy bigger than what is left on the curve fills the rest and refunds the remainder.',
      ...(graduating ? ['The curve is full but its move to a pool failed, so it does not trade until someone retries the move.'] : []),
    ],
  };
}

/**
 * A Soom token's market. The whole supply opens one v4 position at launch, from
 * the opening price down to the lowest tick, with ETH as currency0. Buys move the
 * price down into it, so the ETH it holds is what buyers have paid in and sellers
 * not yet taken out. The position is locked for good: nothing graduates or closes.
 */
async function readSoom(client: PublicClient, network: LaunchpadNetwork, token: Address): Promise<LaunchMarket> {
  const s = network.soom;
  const launch = await client.readContract({ address: s.factory, abi: soomFactoryAbi, functionName: 'launchOf', args: [token] });
  if (launch.createdAt === 0) throw new NotOnLaunchpadError('soom', token);

  const id = launch.poolId;
  // Through the router every Leviosa wallet is one trader to Soom: its modules see the router.
  const terms = (isBuy: boolean) =>
    client.readContract({ address: s.hook, abi: soomHookAbi, functionName: 'tradeTerms', args: [token, network.router, isBuy] });
  const [pool, [, buyExtraBps, snipeBps, refusedBy], [, sellExtraBps], modules] = await Promise.all([
    client.readContract({ address: s.hook, abi: soomHookAbi, functionName: 'launches', args: [id] }),
    terms(true),
    terms(false),
    client.readContract({ address: s.hook, abi: soomHookAbi, functionName: 'modulesOf', args: [id] }),
  ]);
  const [, tickSpacing, initialized, feeBps, protocolShareBps, , , split, , , , openSqrtPriceX96] = pool;

  const slot0Key = v4Slot0Key({ currency0: zeroAddress, currency1: token, fee: 0, tickSpacing, hooks: s.hook });
  const load = (slot: Hex) => client.readContract({ address: s.poolManager, abi: poolManagerAbi, functionName: 'extsload', args: [slot] });
  const capped = modules.some((module) => getAddress(module) === s.walletCap);
  const [slot0, liquidity, capOn] = await Promise.all([
    load(slot0Key),
    load(v4LiquidityKey(slot0Key)),
    capped ? client.readContract({ address: s.walletCap, abi: soomWalletCapAbi, functionName: 'capOn', args: [id] }) : false,
  ]);
  const room = capOn
    ? await client.readContract({ address: s.walletCap, abi: soomWalletCapAbi, functionName: 'roomOf', args: [id, network.router] })
    : null;
  const { sqrtPriceX96 } = decodeV4Slot0(slot0);
  const liquidityWei = v4EthBelow(BigInt(liquidity), sqrtPriceX96, openSqrtPriceX96);

  const refused = refusedBy !== zeroAddress;
  const extra = Number(buyExtraBps);
  const pct = (bps: number) => `${bps / 100}%`;
  const share = (part: number) => pct(Math.round((part * (10_000 - protocolShareBps)) / 10_000));
  const shares = [
    `${pct(protocolShareBps)} of it to Soom`,
    ...([
      [split.creator, 'to the creator'],
      [split.holders, 'to holders'],
      [split.burn, 'to buy and burn the token'],
    ] as const)
      .filter(([part]) => part > 0)
      .map(([part, to]) => `${share(part)} ${to}`),
  ];
  return {
    launchpad: 'soom',
    token,
    phase: 'pool',
    progress: null,
    // ETH is currency0, so the pool prices tokens per ETH. Soom tokens have 18 decimals.
    priceWei: sqrtPriceX96 > 0n ? (Q192 * WAD) / (sqrtPriceX96 * sqrtPriceX96) : null,
    liquidityWei,
    venueFeeBps: feeBps + extra,
    buyable: initialized && !refused && room !== 0n,
    sellable: initialized && liquidityWei !== null && liquidityWei > 0n,
    venue: { kind: 'soom', router: s.router },
    notes: [
      `Trades in a Uniswap v4 pool from launch, whose liquidity is locked for good. Each trade pays ${feeBps} bps in ETH: ${shares.slice(0, -1).join(', ')} and ${shares.at(-1)}.`,
      ...(extra > 0 ? [`This launch's modules add ${extra} bps to a buy through the router.`] : []),
      ...(sellExtraBps > 0n ? [`A sale pays ${sellExtraBps} bps more right now, on top of the fee.`] : []),
      ...(snipeBps > 0n ? [`The launch is seconds old: a buy also pays a ${snipeBps} bps snipe tax, which halves every second.`] : []),
      ...(refused
        ? ['This launch lets only Dojang-verified wallets buy right now. Soom sees every Leviosa wallet as the router, which is not verified, so buys are refused.']
        : []),
      ...(room !== null
        ? [
            `A wallet cap is on: Soom counts every Leviosa wallet as one trader, the router, which can buy ${formatEther(room)} more tokens in all until the cap lifts.`,
          ]
        : []),
    ],
  };
}

/**
 * The ETH in a v4 position whose currency0 is ETH and whose top edge is `upper`,
 * at the price `sqrtPriceX96` within it: L·(√upper − √p)/(√p·√upper). Soom opens
 * each pool with one such position reaching down to the lowest tick.
 */
export function v4EthBelow(liquidityWord: bigint, sqrtPriceX96: bigint, upperSqrtPriceX96: bigint): bigint | null {
  if (sqrtPriceX96 === 0n || upperSqrtPriceX96 === 0n) return null;
  if (sqrtPriceX96 >= upperSqrtPriceX96) return 0n;
  const liquidity = liquidityWord & ((1n << 128n) - 1n);
  return ((liquidity << 96n) * (upperSqrtPriceX96 - sqrtPriceX96)) / upperSqrtPriceX96 / sqrtPriceX96;
}

/** Whether a read failed because the contract reverted with this error, not for want of a node. */
function revertedWith(error: unknown, errorName: string): boolean {
  if (!(error instanceof BaseError)) return false;
  const reverted = error.walk((cause) => cause instanceof ContractFunctionRevertedError);
  return reverted instanceof ContractFunctionRevertedError && reverted.data?.errorName === errorName;
}

// --- shared ----------------------------------------------------------------

function readPool(
  client: PublicClient,
  factory: Address,
  token: Address,
  paired: Address,
  fee = ONE_PERCENT_TIER,
): Promise<Address> {
  return client.readContract({ address: factory, abi: v3FactoryAbi, functionName: 'getPool', args: [token, paired, fee] });
}

async function readV3Spot(client: PublicClient, weth: Address, token: Address, pool: Address) {
  if (pool === zeroAddress) return { priceWei: null, liquidityWei: null };
  const [slot0, token0, liquidityWei] = await Promise.all([
    client.readContract({ address: pool, abi: v3PoolAbi, functionName: 'slot0' }),
    client.readContract({ address: pool, abi: v3PoolAbi, functionName: 'token0' }),
    client.readContract({ address: weth, abi: erc20Abi, functionName: 'balanceOf', args: [pool] }),
  ]);
  const sqrtPriceX96 = slot0[0];
  if (sqrtPriceX96 === 0n) return { priceWei: null, liquidityWei };
  const squared = sqrtPriceX96 * sqrtPriceX96;
  const tokenIsToken0 = getAddress(token0) === getAddress(token);
  return { priceWei: tokenIsToken0 ? (squared * WAD) / Q192 : (Q192 * WAD) / squared, liquidityWei };
}

interface V4PoolKey {
  currency0: Address;
  currency1: Address;
  fee: number;
  tickSpacing: number;
  hooks: Address;
}

/** The id a v4 pool manager files a pool under: the hash of its key. */
export function v4PoolId(key: V4PoolKey): Hex {
  return keccak256(
    encodeAbiParameters(
      [{ type: 'address' }, { type: 'address' }, { type: 'uint24' }, { type: 'int24' }, { type: 'address' }],
      [key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks],
    ),
  );
}

/** The storage slot of a v4 pool's slot0: `pools[poolId]` in the PoolManager. */
export function v4Slot0Key(key: V4PoolKey): Hex {
  return keccak256(concat([v4PoolId(key), pad(toHex(V4_POOLS_SLOT), { size: 32 })]));
}

/** A v4 pool keeps its in-range liquidity three slots after slot0, in the low 128 bits. */
export function v4LiquidityKey(slot0Key: Hex): Hex {
  return toHex(BigInt(slot0Key) + 3n, { size: 32 });
}

/**
 * The ETH side of a v4 pool whose currency0 is ETH, at its current price: L / sqrtPrice.
 * The singleton holds every pool's ETH together, so there is no balance to read. This is
 * the ETH actually in the pool where its liquidity is one full-range position, as the
 * Gamapad hook's is.
 */
export function v4EthDepth(liquidityWord: bigint, sqrtPriceX96: bigint): bigint | null {
  if (sqrtPriceX96 === 0n) return null;
  return ((liquidityWord & ((1n << 128n) - 1n)) << 96n) / sqrtPriceX96;
}

/** slot0 packs sqrtPriceX96 (160 bits), tick (24) and protocolFee (24), low to high. */
export function decodeV4Slot0(word: Hex): { sqrtPriceX96: bigint; protocolFee: number } {
  const value = BigInt(word);
  return { sqrtPriceX96: value & ((1n << 160n) - 1n), protocolFee: Number((value >> 184n) & 0xffffffn) };
}

/** A 0–1 ratio with four digits, without losing bigint precision on the way. */
function ratio(part: bigint, whole: bigint): number {
  if (whole === 0n) return 0;
  return Math.min(Number((part * 10_000n) / whole) / 10_000, 1);
}
