import { getAddress, type Address } from 'viem';
import { z } from 'zod';

/** Every launchpad the wallet trades on. */
export const LAUNCHPAD_IDS = [
  'gamapad',
  'deuslaunch',
  'jakdupump',
  'joseon',
  'floor1',
  'notus',
  'gasok',
  'giwamarkets',
  'giwadotfun',
  'giwatools',
  'gamalaunchpad',
  'naruswap',
  'ammora',
  'giwater',
  'gamawin',
  'custos',
  'vorda',
  'soom',
] as const;

export type LaunchpadId = (typeof LAUNCHPAD_IDS)[number];

export const LAUNCHPAD_NAMES: Readonly<Record<LaunchpadId, string>> = {
  gamapad: 'Gamapad',
  deuslaunch: 'DeusLaunch',
  jakdupump: 'JakduPump',
  joseon: 'Joseon.fun',
  floor1: 'Floor1',
  notus: 'Notus',
  gasok: 'Gasok.fun',
  giwamarkets: 'GIWA.MARKETS',
  giwadotfun: 'Giwadotfun',
  giwatools: 'GiwaTools',
  gamalaunchpad: 'GamaLaunchpad',
  naruswap: 'Naruswap',
  ammora: 'Ammora',
  giwater: 'Giwater',
  gamawin: 'Gama.win',
  custos: 'Custos',
  vorda: 'Vorda',
  soom: 'Soom',
};

export function isLaunchpadId(value: unknown): value is LaunchpadId {
  return typeof value === 'string' && (LAUNCHPAD_IDS as readonly string[]).includes(value);
}

/**
 * Every launchpad address on one chain, plus the fee router.
 *
 * Loaded from `packages/contracts/deployments/launchpads.<chainId>.json` rather
 * than written here. Testnet addresses all change at mainnet, so a launch has to
 * be a new file, not a code change.
 */
export interface LaunchpadNetwork {
  chainId: number;
  /** Canonical WETH. Joseon.fun runs its own; see `joseon.weth`. */
  weth: Address;
  /** `LeviosaLaunchRouter`: takes the platform fee in the trade's transaction. */
  router: Address;
  gamapad: {
    factory: Address;
    feePolicy: Address;
    hook: Address;
    poolManager: Address;
    dexRouter: Address;
    deployBlock: bigint;
  };
  deuslaunch: { factory: Address; dexFactory: Address; dexRouter: Address; quoter: Address; deployBlock: bigint };
  /** JakduPump replaced its factory twice; all three share one AMM and one event. */
  jakdupump: { factories: Address[]; dexFactory: Address; dexRouter: Address; deployBlock: bigint };
  joseon: {
    factory: Address;
    registry: Address;
    dexFactory: Address;
    dexRouter: Address;
    weth: Address;
    deployBlock: bigint;
  };
  floor1: { factory: Address; market: Address; deployBlock: bigint };
  notus: { launchpad: Address; deployBlock: bigint };
  /** Gasok launched from two contracts over time; both emit the same event. */
  gasok: { launchpads: Address[]; dexFactory: Address; dexRouter: Address; quoter: Address; deployBlock: bigint };
  giwamarkets: { pump: Address; deployBlock: bigint };
  giwadotfun: { launchpad: Address; dexFactory: Address; dexRouter: Address; deployBlock: bigint };
  giwatools: { launchpad: Address; deployBlock: bigint };
  /**
   * GamaLaunchpad redeployed several times; every version shares one DEX and one event.
   * `poolLaunchpads` trade their graduated tokens against the pair themselves: those
   * tokens refuse the plain V2 route.
   */
  gamalaunchpad: { launchpads: Address[]; poolLaunchpads: Address[]; dexFactory: Address; dexRouter: Address; deployBlock: bigint };
  /** `factory` issues the tokens and `dexRouter` trades them. */
  naruswap: { factory: Address; dexFactory: Address; dexRouter: Address; deployBlock: bigint };
  /**
   * `adapter` trades a curve for the router, and `dexRouter` a pool the curve migrated to.
   * `mainRouter` alone trades `mainPools`, which Ammora opened itself against WETH.
   */
  ammora: {
    factory: Address;
    dexRouter: Address;
    adapter: Address;
    mainRouter: Address;
    mainPools: { token: Address; pool: Address }[];
    deployBlock: bigint;
  };
  /** A DEX, not a launchpad: PancakeSwap Infinity pools, traded through `adapter`. */
  giwater: { vault: Address; poolManager: Address; adapter: Address; deployBlock: bigint };
  /** Every curve and every graduated pool lives in `poolManager`; `tradeRouter` trades either. */
  gamawin: { factory: Address; tradeRouter: Address; poolManager: Address; deployBlock: bigint };
  /** One contract holds every curve, keyed by launch id, and trades them all. */
  custos: { launchpad: Address; deployBlock: bigint };
  /** One contract holds every curve; a sold-out curve moves to Vorda's own V2 fork, traded through `dexRouter`. */
  vorda: { launchpad: Address; dexFactory: Address; dexRouter: Address; deployBlock: bigint };
  /**
   * Every token opens a Uniswap v4 pool on Soom's own `poolManager` at launch, with
   * `hook` charging the fee, and trades through `router` for life. `walletCap` is
   * the module that caps each trader's buys for a window after launch.
   */
  soom: { factory: Address; router: Address; hook: Address; poolManager: Address; walletCap: Address; deployBlock: bigint };
}

const address = z
  .string()
  .regex(/^0x[0-9a-fA-F]{40}$/)
  .transform((value) => getAddress(value));
const deployBlock = z.number().int().nonnegative().transform(BigInt);

const RegistrySchema = z.object({
  chainId: z.number().int().positive(),
  weth: address,
  launchpads: z.object({
    gamapad: z.object({
      factory: address,
      feePolicy: address,
      hook: address,
      poolManager: address,
      dexRouter: address,
      deployBlock,
    }),
    deuslaunch: z.object({ factory: address, dexFactory: address, dexRouter: address, quoter: address, deployBlock }),
    jakdupump: z.object({ factories: z.array(address).min(1), dexFactory: address, dexRouter: address, deployBlock }),
    joseon: z.object({
      factory: address,
      registry: address,
      dexFactory: address,
      dexRouter: address,
      weth: address,
      deployBlock,
    }),
    floor1: z.object({ factory: address, market: address, deployBlock }),
    notus: z.object({ launchpad: address, deployBlock }),
    gasok: z.object({
      launchpads: z.array(address).min(1),
      dexFactory: address,
      dexRouter: address,
      quoter: address,
      deployBlock,
    }),
    giwamarkets: z.object({ pump: address, deployBlock }),
    giwadotfun: z.object({ launchpad: address, dexFactory: address, dexRouter: address, deployBlock }),
    giwatools: z.object({ launchpad: address, deployBlock }),
    gamalaunchpad: z
      .object({ launchpads: z.array(address).min(1), poolLaunchpads: z.array(address).default([]), dexFactory: address, dexRouter: address, deployBlock })
      .refine((g) => g.poolLaunchpads.every((p) => g.launchpads.includes(p)), 'every pool launchpad is also a launchpad'),
    naruswap: z.object({ factory: address, dexFactory: address, dexRouter: address, deployBlock }),
    ammora: z.object({
      factory: address,
      dexRouter: address,
      adapter: address,
      mainRouter: address,
      mainPools: z.array(z.object({ token: address, pool: address })),
      deployBlock,
    }),
    giwater: z.object({ vault: address, poolManager: address, adapter: address, deployBlock }),
    gamawin: z.object({ factory: address, tradeRouter: address, poolManager: address, deployBlock }),
    custos: z.object({ launchpad: address, deployBlock }),
    vorda: z.object({ launchpad: address, dexFactory: address, dexRouter: address, deployBlock }),
    soom: z.object({ factory: address, router: address, hook: address, poolManager: address, walletCap: address, deployBlock }),
  }),
});

/**
 * Validates a launchpad registry and pairs it with the deployed fee router.
 *
 * Strict on purpose: a mistyped address here sends real money to the wrong
 * contract, so a malformed registry stops the boot rather than a trade.
 */
export function loadLaunchpadNetwork(json: unknown, router: string): LaunchpadNetwork {
  const parsed = RegistrySchema.parse(json);
  return { chainId: parsed.chainId, weth: parsed.weth, router: getAddress(router), ...parsed.launchpads };
}
