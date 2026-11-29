import { getAddress, type Address } from 'viem';
import type { ExecutionPlan } from './planner.js';

/**
 * Refusal reasons, shared verbatim with the SSE `blocked` event so the UI has
 * exactly one vocabulary to render.
 */
export type PolicyReason = 'LIMIT_EXCEEDED' | 'BLACKLISTED' | 'NOT_VERIFIED' | 'TIER_TOO_LOW';

export type PolicyVerdict =
  | { ok: true; requires2fa: boolean }
  | { ok: false; reason: PolicyReason; detail: string };

export interface TierLimits {
  dailyKrw: bigint;
  perTxKrw: bigint;
  stepUpKrw: bigint;
}

/** Everything the on-chain guard would read, fetched once per plan. */
export interface PolicyState {
  tier: number;
  limits: TierLimits;
  /** From `LeviosaDelegate.remainingDailyKrw()`. */
  remainingDailyKrw: bigint;
  verifiedTransferMode: boolean;
  /** Addresses the registry blacklists, lowercased or checksummed — both work. */
  blacklisted: readonly Address[];
  /** Addresses accepted while Verified Transfer is on. */
  verifiedRecipients: readonly Address[];
  /**
   * Turns an address into something a person recognises, for the refusal text.
   *
   * Affects wording only, never the verdict. "익명 투자방은 차단된 상대예요"
   * tells the user what happened; the same sentence with a 42-character hex
   * string tells them nothing, and this is the one message in the product that
   * exists purely to be understood.
   */
  label?: (address: Address) => string | undefined;
}

/**
 * Reproduces `LeviosaDelegate`'s checks off-chain.
 *
 * The contract is the authority; this exists so a refusal can be *explained*
 * before the user is asked to sign. Letting the chain reject it instead would
 * cost a signature prompt and surface as a raw revert, and the demo's whole
 * point is that the user is told why in plain Korean.
 *
 * It is intentionally a mirror, not a gate: anything this misses is still
 * caught on-chain, so a drift between the two degrades the explanation, never
 * the enforcement.
 */
export function precheckPlan(plan: ExecutionPlan, state: PolicyState): PolicyVerdict {
  const blacklist = toSet(state.blacklisted);
  const verified = toSet(state.verifiedRecipients);
  const name = (address: Address) => state.label?.(address) ?? address;

  // 1. Blacklist wins over everything, including a raised tier.
  for (const address of counterparties(plan)) {
    if (blacklist.has(address)) {
      return {
        ok: false,
        reason: 'BLACKLISTED',
        detail: `${name(address)} is blocked. Don't send money here.`,
      };
    }
  }

  // 2. Verified Transfer, when the user has left it on. Registering a deposit
  //    address sends it nothing — the rule applies to the deposits made to it
  //    later, which the deposit book then satisfies.
  if (state.verifiedTransferMode && plan.action !== 'register_deposit_address') {
    for (const address of counterparties(plan)) {
      if (!verified.has(address)) {
        return {
          ok: false,
          reason: 'NOT_VERIFIED',
          detail: `${address} is not a verified recipient. Turn off Verified Transfer to send anyway.`,
        };
      }
    }
  }

  // 3. A tier with no configured ceiling cannot transact at all.
  if (state.limits.dailyKrw === 0n) {
    return {
      ok: false,
      reason: 'TIER_TOO_LOW',
      detail: `Tier ${state.tier} has no spending allowance configured.`,
    };
  }

  // 4. Per-batch ceiling.
  if (plan.maxOutflowKrw > state.limits.perTxKrw) {
    return {
      ok: false,
      reason: 'LIMIT_EXCEEDED',
      detail:
        `That exceeds your per-transfer limit of ${formatKrw(state.limits.perTxKrw)} ` +
        `(requested ${formatKrw(plan.maxOutflowKrw)}).`,
    };
  }

  // 5. Rolling 24h window. Checked after the per-tx cap so the message names
  //    the tighter of the two constraints, which is the one worth acting on.
  if (plan.maxOutflowKrw > state.remainingDailyKrw) {
    return {
      ok: false,
      reason: 'LIMIT_EXCEEDED',
      detail:
        `That exceeds what is left of today's limit, ${formatKrw(state.remainingDailyKrw)} ` +
        `(requested ${formatKrw(plan.maxOutflowKrw)}).`,
    };
  }

  return {
    ok: true,
    requires2fa: state.limits.stepUpKrw > 0n && plan.maxOutflowKrw >= state.limits.stepUpKrw,
  };
}

/**
 * Addresses the plan hands value to.
 *
 * Only the resolved recipient counts. Contract targets — the token, the router,
 * the pool — are governed by the registry's allowlist, not by the recipient
 * rules, and treating them as counterparties would block every swap.
 */
function counterparties(plan: ExecutionPlan): Address[] {
  return plan.recipient ? [getAddress(plan.recipient.address)] : [];
}

function toSet(addresses: readonly Address[]): Set<Address> {
  return new Set(addresses.map((a) => getAddress(a)));
}

const WAD = 10n ** 18n;

function formatKrw(amount: bigint): string {
  return `₩${(amount / WAD).toLocaleString('en-US')}`;
}
