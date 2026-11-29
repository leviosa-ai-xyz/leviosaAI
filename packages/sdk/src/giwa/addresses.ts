import { getAddress, isAddress, zeroAddress, type Address } from 'viem';
import { GIWA_SEPOLIA_CHAIN_ID } from './chain.js';

/**
 * Shape of `packages/contracts/deployments/<chainId>.json`, written by
 * `script/Deploy.s.sol`.
 */
export interface Deployment {
  chainId: number;
  krwOracle: Address;
  dojang: Address;
  krw: Address;
  policyRegistry: Address;
  delegate: Address;
  uniswapV3Factory: Address;
  miniV3Manager: Address;
  weth9: Address;
  poolFee: number;
  /**
   * The original KRW/WETH9 pool. Kept addressable for history, but it holds
   * only ~15,000원 of depth — testnet ETH is faucet-capped — so a demo-sized
   * swap through it prices catastrophically. Trade against the mock pools.
   */
  krwWethPool: Address;
  /** Freely mintable mocks, which is what lets their pools be deep. */
  mweth: Address;
  /** 8 decimals, unlike everything else here. */
  mwbtc: Address;
  krwMwethPool: Address;
  krwMwbtcPool: Address;
  /** ERC-4626 KRW savings (예치). */
  savingsVault?: Address;
  /** Tier source combining the local issuer with GIWA Dojang. */
  dojangAdapter?: Address;
  /** GIWA's DojangScroll — Upbit Korea's on-chain address verification. */
  dojangScroll?: Address;
  /** `LeviosaLaunchRouter`: launchpad trades, with the platform fee. */
  launchRouter?: Address;
  /** `SessionScope`: what a session key may call. */
  sessionScope?: Address;
  /** `LeviosaFeeVault`: the router's treasury, which pays referrers and cashback. */
  feeVault?: Address;
}

/** Every key in {@link Deployment} that must hold a contract address. */
const ADDRESS_KEYS = [
  'krwOracle',
  'dojang',
  'krw',
  'policyRegistry',
  'delegate',
  'uniswapV3Factory',
  'miniV3Manager',
  'weth9',
  'krwWethPool',
  'mweth',
  'mwbtc',
  'krwMwethPool',
  'krwMwbtcPool',
] as const satisfies readonly (keyof Deployment)[];

/** Keys added by later deploy scripts. Validated when present. */
const OPTIONAL_ADDRESS_KEYS = [
  'savingsVault',
  'dojangAdapter',
  'dojangScroll',
  'launchRouter',
  'sessionScope',
  'feeVault',
] as const satisfies readonly (keyof Deployment)[];

export type DeploymentAddressKey = (typeof ADDRESS_KEYS)[number] | (typeof OPTIONAL_ADDRESS_KEYS)[number];

export class DeploymentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DeploymentError';
  }
}

/**
 * Validates and normalises a deployment manifest.
 *
 * Deliberately strict: a half-filled manifest is the single most likely cause of
 * a demo failing in a way that looks like a chain problem, so every address is
 * checksummed and rejected here rather than surfacing later as an opaque revert.
 */
export function loadDeployment(json: unknown): Deployment {
  if (typeof json !== 'object' || json === null) {
    throw new DeploymentError('Deployment manifest must be a JSON object.');
  }
  const raw = json as Record<string, unknown>;

  const chainId = Number(raw['chainId']);
  if (!Number.isInteger(chainId) || chainId <= 0) {
    throw new DeploymentError(`Deployment is missing a valid "chainId" (got ${String(raw['chainId'])}).`);
  }

  const poolFee = Number(raw['poolFee']);
  if (!Number.isInteger(poolFee) || poolFee <= 0) {
    throw new DeploymentError(`Deployment is missing a valid "poolFee" (got ${String(raw['poolFee'])}).`);
  }

  const out: Partial<Deployment> = { chainId, poolFee };

  for (const key of ADDRESS_KEYS) {
    const value = raw[key];
    if (typeof value !== 'string' || !isAddress(value)) {
      throw new DeploymentError(`Deployment key "${key}" is not an address (got ${String(value)}).`);
    }
    out[key] = getAddress(value);
  }

  for (const key of OPTIONAL_ADDRESS_KEYS) {
    const value = raw[key];
    if (value === undefined) continue;
    if (typeof value !== 'string' || !isAddress(value)) {
      throw new DeploymentError(`Deployment key "${key}" is not an address (got ${String(value)}).`);
    }
    out[key] = getAddress(value);
  }

  return out as Deployment;
}

/**
 * Reads one address, refusing the zero address.
 *
 * The manifest is generated before the frontend is wired up, so during
 * development a key can legitimately exist but still be a placeholder. Failing
 * here names the missing contract instead of sending a transaction into the void.
 */
export function requireAddress(deployment: Deployment, key: DeploymentAddressKey): Address {
  const value = deployment[key];
  if (value === undefined || value === zeroAddress) {
    throw new DeploymentError(
      `Contract "${key}" is not deployed yet on chain ${deployment.chainId}. ` +
        'Run `pnpm contracts:deploy` and reload the manifest.',
    );
  }
  return value;
}

/** Guards against pointing a GIWA-only stack at some other chain. */
export function assertGiwaSepolia(deployment: Deployment): void {
  if (deployment.chainId !== GIWA_SEPOLIA_CHAIN_ID) {
    throw new DeploymentError(
      `Expected a GIWA Sepolia deployment (${GIWA_SEPOLIA_CHAIN_ID}), got chain ${deployment.chainId}.`,
    );
  }
}

/**
 * Sentinel for native ETH across the oracle, the registry and the delegate.
 * Native ETH has no ERC-20 address, so the whole stack agrees to call it zero.
 */
export const NATIVE_ASSET = zeroAddress;
