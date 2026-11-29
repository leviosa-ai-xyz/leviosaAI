import type { Address } from 'viem';

/**
 * CallPut on GIWA Sepolia: request-based options, filled by CallPut's keeper
 * against its AMM vault, paid in CallPut's own test USDC.
 *
 * Addresses are CallPut's published GIWA contract reference, checked on chain
 * (the options token per asset is what `OptionsMarket.getOptionsTokenByIndex`
 * returns). Testnet only: every one of them changes at mainnet.
 */
export const CALLPUT_CHAIN_ID = 91342;

export const CALLPUT_FEED_URL = 'https://app-data-giwa.s3.ap-southeast-1.amazonaws.com/market-data.json';

export const CALLPUT_CONTRACTS = {
  positionManager: '0x8cB54E8df9146220a09cAa9a69fc4B303dD66E69',
  settleManager: '0x04bE0bb52BEb45476AD08b3816bd264e4c1A089C',
  /** Takes the USDC of an open (the spender to approve) and operates position tokens on a close. */
  controller: '0x95D1013be04e2D7da6C7E6e96fbC4dAE16Ee23F2',
  optionsMarket: '0x0899213428E3eF7f1D590e37BF8363E19Cc27f4e',
  /** CallPut's test USDC (6 dp). Not Circle USDC, and not Mulle's test USDC either. */
  usdc: '0x79AD98fA252D64A9095f83cc6FaF4243E0d01d48',
  /** `claim()` sends `dispenseAmount()` USDC, once per `cooldown()` per address. */
  usdcFaucet: '0x6FabB8978a449A77bB1713A055cb79e8a916D80e',
} as const satisfies Record<string, Address>;

export const CALLPUT_USDC_DECIMALS = 6;

export type UnderlyingKind = 'crypto' | 'stock' | 'etf';

export interface Underlying {
  /** CallPut's asset index, the first 16 bits of every option and position id. */
  index: number;
  decimals: number;
  kind: UnderlyingKind;
  /** The ERC-1155 that holds this asset's spread positions. */
  optionsToken: Address;
  name: string;
}

/** The underlyings CallPut lists on GIWA, in its own index order. */
export const CALLPUT_UNDERLYINGS = {
  BTC: { index: 1, decimals: 8, kind: 'crypto', optionsToken: '0x41C7ac8499B816f3855Ae50A8f83B9cCC4a5ef1C', name: 'Bitcoin' },
  ETH: { index: 2, decimals: 18, kind: 'crypto', optionsToken: '0xeB23B7D203fD855460D553D399FFDE097D212330', name: 'Ethereum' },
  TSLA: { index: 3, decimals: 18, kind: 'stock', optionsToken: '0x3e76b638B6a155Ed11f6786EB1c5D4F76c73ee33', name: 'Tesla' },
  QQQ: { index: 4, decimals: 18, kind: 'etf', optionsToken: '0x2Ee3D8975294f708305d3b89badF21cd6C30ae15', name: 'Nasdaq 100 ETF' },
  SPY: { index: 5, decimals: 18, kind: 'etf', optionsToken: '0xEd4E831748478c792a9A999795D5C760722B4E4B', name: 'S&P 500 ETF' },
  EWY: { index: 6, decimals: 18, kind: 'etf', optionsToken: '0x23024a86556898631854fF4bB9eB150b3B6D021B', name: 'MSCI Korea ETF' },
  NVDA: { index: 7, decimals: 18, kind: 'stock', optionsToken: '0xf450e2123089A71AC900d1eBb3021d9bAd207989', name: 'NVIDIA' },
  COIN: { index: 8, decimals: 18, kind: 'stock', optionsToken: '0x2FB3db24D0896180976074f5261DFBeBfB274bC3', name: 'Coinbase' },
  SPCX: { index: 9, decimals: 18, kind: 'stock', optionsToken: '0x177C0b73884b55943A7f34f40414A83bfccb3a07', name: 'SpaceX' },
  MU: { index: 10, decimals: 18, kind: 'stock', optionsToken: '0x3884B05F004833cfF557f92940ec980499f2BD89', name: 'Micron' },
  SKHY: { index: 11, decimals: 18, kind: 'stock', optionsToken: '0x5CA572Ebd1473858d4Fb91e52573450022a625d2', name: 'SK hynix' },
  SNDK: { index: 12, decimals: 18, kind: 'stock', optionsToken: '0xA7F820af600221871Be838533696925020d25B73', name: 'Sandisk' },
  DRAM: { index: 13, decimals: 18, kind: 'etf', optionsToken: '0x1b5a053107C520E09248D8b24e169a4613892957', name: 'Memory ETF' },
} as const satisfies Record<string, Underlying>;

export type UnderlyingSymbol = keyof typeof CALLPUT_UNDERLYINGS;
export const UNDERLYING_SYMBOLS = Object.keys(CALLPUT_UNDERLYINGS) as UnderlyingSymbol[];

export function isUnderlyingSymbol(value: unknown): value is UnderlyingSymbol {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(CALLPUT_UNDERLYINGS, value);
}

export function underlyingByIndex(index: number): UnderlyingSymbol | null {
  return UNDERLYING_SYMBOLS.find((s) => CALLPUT_UNDERLYINGS[s].index === index) ?? null;
}

/**
 * CallPut's protocol constants, as its own agent quotes them: a combo open pays
 * 0.03% of notional, capped at 12.5% of the premium. The keeper fills within
 * 180 seconds or cancels.
 */
export const OPEN_FEE_RATE = 0.0003;
export const FEE_CAP_OF_PREMIUM = 0.125;
/** The smallest spread CallPut fills, as the mark difference per unit, in USD. */
export const MIN_SPREAD_VALUE: Partial<Record<UnderlyingSymbol, number>> = { BTC: 60, ETH: 3 };
export const DEFAULT_MIN_SPREAD_VALUE = 0.01;
/** A fill below this share of the asked size is refused (CallPut's own default). */
export const DEFAULT_MIN_FILL_RATIO = 0.78;
/** Paid in ETH with every open and close; read live, this is only the fallback. */
export const EXECUTION_FEE_FALLBACK_WEI = 60_000_000_000_000n;
/** Refuse anything above this: a fee read that high is a misconfiguration, not a price. */
export const EXECUTION_FEE_MAX_WEI = 300_000_000_000_000n;
