import { LeviosaError } from './errors.js';
import type { Messages } from './messages.js';

/**
 * Signing guards. The backend decides what to sign; these decide whether the
 * wallet agrees. A compromised or buggy backend (or anything between it and the
 * client) must not be able to redirect a signature to a contract of its
 * choosing. Same allowlists as the Leviosa consumer app.
 */

/** Biconomy Nexus implementation — the only EIP-7702 delegate a user may be asked to sign for. */
export const TRUSTED_7702_DELEGATES: readonly string[] = ['0x00000000383e8cbe298514674ea60ee1d1de50ac'];

/** Hyperliquid Bridge2 on Arbitrum — the only recipient of a HyperCore deposit from Arbitrum. */
export const HYPERCORE_BRIDGE2 = '0x2df1c51e09aecf9cacb7bc98cb1742757f163df7';

/** Native USDC per chain. */
export const CANONICAL_USDC: Readonly<Record<number, string>> = {
  1: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
  10: '0x0b2c639c533813f4aa9d7837caf62653d097ff85',
  137: '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359',
  8453: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
  42161: '0xaf88d065e77c8cc2239327c5edb3a432268e5831',
  59144: '0x176211869ca2b568f2a7d4ee941e073a821ee1ff',
};

/** Angle Merkl distributor — same CREATE2 address on every supported chain. */
export const MERKL_DISTRIBUTORS: readonly string[] = ['0x3ef3d8ba38ebe18db133cec108f4d14ce00dd9ae'];

const eq = (a?: string | null, b?: string | null) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
const isAddr = (a?: string | null): a is string => !!a && /^0x[0-9a-fA-F]{40}$/.test(a);

export function assertTrustedDelegate(address: string | undefined, trusted: readonly string[], m: Messages): void {
  if (!isAddr(address) || !trusted.some((t) => eq(t, address))) throw new LeviosaError('UNSAFE_REQUEST', m.unsafeDelegate(address ?? 'none'), { address });
}

/** HyperCore deposit system address: 0x20 ‖ 15 zero bytes ‖ 4-byte token index. */
export function assertHyperCoreSystemAddress(to: string | undefined, m: Messages): void {
  const ok = isAddr(to) && /^0x20(0){30}[0-9a-f]{8}$/.test(to.toLowerCase());
  if (!ok) throw new LeviosaError('UNSAFE_REQUEST', m.unsafeTarget('HyperCore deposit', to ?? 'none'), { to });
}

export function assertAllowed(target: string | undefined, allowed: readonly (string | undefined)[], label: string, m: Messages): void {
  if (!isAddr(target) || !allowed.some((a) => eq(a, target))) throw new LeviosaError('UNSAFE_REQUEST', m.unsafeTarget(label, target ?? 'none'), { target });
}
